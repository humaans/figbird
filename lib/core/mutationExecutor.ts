import type { EntityReplica } from './entityReplica.js'
import type { Adapter, AdapterTransactionOperation } from '../adapters/adapter.js'
import { normalizeError } from './errors.js'
import { GatedMutationAttempt } from './gatedMutationAttempt.js'
import {
  MutationLanes,
  MUTATION_EVENT_TYPE,
  needsMutationRead,
  type MutationLane,
  type MutationOutcome,
  type LaneSettlement,
  type ReleasedLaneEffects,
} from './mutationLanes.js'
import { MutationTracker, type MutationActivity } from './mutationTracker.js'
import {
  MutationSupersededError,
  type RegisteredMutation,
  type ScheduledMutationControl,
} from './mutationQueue.js'
import type { QueryTelemetry } from './queryTelemetry.js'
import type { ForeignKey } from './schema.js'
import {
  entityKey,
  type ItemId,
  type MutationDescriptor,
  type CreateMutationDescriptor,
  type Event,
  type TraceCause,
  type ProcessedProjectionEvent,
  type ProcessedServerEvent,
} from './queryTypes.js'

type MutationAdapter = Pick<Adapter, 'mutate' | 'transaction' | 'getId' | 'isItemStale'>

/** Cache effects are applied by the store at its atomic event boundary. */
export interface MutationCache {
  replica(serviceName: string): EntityReplica
  ingest(serviceName: string, event: Event, cause?: TraceCause): void
  invalidate(serviceName: string, ids: readonly ItemId[] | undefined, cause?: TraceCause): void
  project(change: ProcessedProjectionEvent | null, immediate: boolean, cause?: TraceCause): void
  settle(
    settlement: Pick<
      LaneSettlement<QueuedMutation>,
      'authoritativeEvent' | 'visibleEvent' | 'recheck'
    >,
    cause?: TraceCause,
  ): void
  flush(): void
  release(effects: ReleasedLaneEffects): void
  prune(serviceName: string): void
}

type MutationTraceCause = Extract<TraceCause, { kind: 'mutation' }> & { mutationId: number }

interface MutationTrackingContext {
  mutationId: number
  cause?: MutationTraceCause
}

function resolveCreateOptimisticItem(desc: CreateMutationDescriptor): unknown {
  const { optimistic } = desc
  return optimistic == null || typeof optimistic === 'boolean' ? desc.data : optimistic
}

interface MutationTrackingEntry {
  serviceName: string
  method: string
  id?: string | number
  optimistic: boolean
  args: readonly unknown[]
}

interface MutationTrackingHooks<T> {
  onSuccess?: (result: T, context: MutationTrackingContext) => void
  onError?: (error: Error, context: MutationTrackingContext) => void
}

interface TrackedMutation<T> {
  mutationId: number
  cause?: MutationTraceCause
  promise: Promise<T>
}

interface QueuedMutation {
  desc: MutationDescriptor
  args: unknown[]
  optimistic: boolean
  attempt: GatedMutationAttempt
  cause?: MutationTraceCause
  transaction?: QueuedTransaction
  /** Writes holding for this create, aborted in the same settlement when it fails. */
  referencedBy?: Set<ReferencingWrite>
}

/** A write held until the creates its data references succeed. */
interface ReferencingWrite {
  attempt: GatedMutationAttempt
  transaction?: QueuedTransaction
  /** The creates the write waits for, each with the release of its wait. */
  holds: Map<QueuedMutation, () => void>
  /** Roll the write back into `lanes`, because `parent` will never be created. */
  abort(parent: MutationLane, lanes: Set<MutationLane>): void
}

function referenceFailed(write: string, parent: MutationLane): MutationSupersededError {
  return new MutationSupersededError(
    `figbird: cancelled ${write} because the create of the ` +
      `"${parent.serviceName}"/${String(parent.id)} it references failed`,
  )
}

interface QueuedTransaction {
  entries: Array<{ lane: MutationLane; entry: QueuedMutation }>
  readyLaneKeys: Set<string>
  status: 'waiting' | 'running' | 'settled' | 'aborted'
}

/** Owns mutation attempts, per-record ordering, transactions, and activity tracking. */
export class MutationExecutor {
  #adapter: MutationAdapter
  #cache: MutationCache
  #telemetry: Pick<QueryTelemetry, 'emit' | 'mutationCause'>
  #mutationLanes: MutationLanes<QueuedMutation>
  #foreignKeys: ReadonlyMap<string, readonly ForeignKey[]>
  #mutations = new MutationTracker()
  #disposed = false

  constructor({
    adapter,
    cache,
    telemetry,
    foreignKeys = new Map(),
  }: {
    adapter: MutationAdapter
    cache: MutationCache
    telemetry: Pick<QueryTelemetry, 'emit' | 'mutationCause'>
    foreignKeys?: ReadonlyMap<string, readonly ForeignKey[]>
  }) {
    this.#adapter = adapter
    this.#cache = cache
    this.#telemetry = telemetry
    this.#foreignKeys = foreignKeys
    this.#mutationLanes = new MutationLanes(cache.replica, this.#peekId, (current, next) =>
      this.#adapter.isItemStale(current, next),
    )
  }

  get activity(): MutationActivity {
    return this.#mutations
  }

  dispose(): void {
    this.#disposed = true
    this.#mutations.dispose()
  }

  #assertActive(): void {
    if (this.#disposed) throw new Error('figbird: instance has been disposed')
  }

  hasPending(serviceName: string, id: ItemId): boolean {
    return this.#mutationLanes.get(serviceName, id) !== undefined
  }

  hasOptimisticCreate(serviceName: string, id: ItemId): boolean {
    return this.#mutationLanes.hasOptimisticCreate(serviceName, id)
  }

  rebase(event: ProcessedServerEvent, previousVisible: unknown) {
    return this.#mutationLanes.rebase(event, previousVisible)
  }

  overlayEvents(serviceName: string): ProcessedProjectionEvent[] {
    return this.#mutationLanes.overlayEvents(serviceName)
  }

  rechecking(serviceName: string, id: ItemId, queryId: string): void {
    this.#mutationLanes.rechecking(serviceName, id, queryId)
  }

  deferQueryIds(laneKey: string, queryIds: Iterable<string>): boolean {
    return this.#mutationLanes.deferQueryIds(laneKey, queryIds)
  }

  deferProjection(laneKey: string, event: ProcessedProjectionEvent): boolean {
    return this.#mutationLanes.deferProjection(laneKey, event)
  }

  /** Whether the configured adapter promises atomic multi-mutation commits. */
  get supportsTransactions(): boolean {
    return this.#adapter.transaction !== undefined
  }

  /** Commit several keyed CRUD mutations through the adapter's atomic capability. */
  transaction(descs: readonly MutationDescriptor[]): Promise<void> {
    this.#assertActive()
    if (!this.#adapter.transaction) {
      throw new Error('figbird: the configured adapter does not support transactions')
    }
    if (descs.length === 0) return Promise.resolve()

    const keys = new Set<string>()
    const planned = descs.map(desc => {
      if (desc.method === 'create' && Array.isArray(desc.data)) {
        throw new Error(
          'figbird: transaction create calls accept one item; collect multiple create calls instead',
        )
      }
      const id = desc.method === 'create' ? this.#peekId(desc.data) : desc.id
      if (id === undefined || id === null) {
        throw new Error(
          `figbird: transaction ${desc.method} on "${desc.serviceName}" requires a stable entity id`,
        )
      }
      if (desc.method === 'create') this.#assertCreateIdentity(desc)
      const key = JSON.stringify([desc.serviceName, entityKey(id)])
      if (keys.has(key)) {
        throw new Error(
          `figbird: a transaction can mutate "${desc.serviceName}"/${String(id)} only once`,
        )
      }
      keys.add(key)
      return {
        desc,
        id,
        args: this.#buildMutationArgs(desc),
        optimistic: desc.optimistic != null && desc.optimistic !== false,
      }
    })

    const transaction: QueuedTransaction = {
      entries: [],
      readyLaneKeys: new Set(),
      status: 'waiting',
    }
    const promises: Promise<unknown>[] = []

    this.#applyReceivedEvents()
    for (const operation of planned) {
      const lane = this.#mutationLanes.ensure(operation.desc.serviceName, operation.id)
      const entry: QueuedMutation = {
        desc: operation.desc,
        args: operation.args,
        optimistic: operation.optimistic,
        attempt: new GatedMutationAttempt(),
        transaction,
      }
      transaction.entries.push({ lane, entry })
      this.#awaitReferencedCreates(operation.desc, {
        attempt: entry.attempt,
        holds: new Map(),
        transaction,
        abort: (parent, lanes) =>
          this.#abortTransaction(
            transaction,
            referenceFailed(
              `the transaction writing "${lane.serviceName}"/${String(lane.id)}`,
              parent,
            ),
            lanes,
          ),
      })
      const tracked = this.#trackMutation(
        {
          serviceName: operation.desc.serviceName,
          method: operation.desc.method,
          id: operation.id,
          optimistic: operation.optimistic,
          args: operation.args,
        },
        () => entry.attempt.promise,
        {
          onError: (_error, { mutationId, cause }) => {
            if (!operation.optimistic) return
            this.#telemetry.emit({
              kind: 'mutate:rollback',
              mutationId,
              ...(cause ? { traceId: cause.traceId } : {}),
              serviceName: operation.desc.serviceName,
              method: operation.desc.method,
              id: operation.id,
            })
          },
        },
      )
      if (tracked.cause) entry.cause = tracked.cause
      promises.push(tracked.promise)
      this.#cache.project(this.#mutationLanes.enqueue(lane, entry), false, tracked.cause)
    }

    // All affected services are projected before observers are notified.
    this.#cache.flush()
    for (const { lane, entry } of transaction.entries) {
      entry.attempt.whenReady(() => {
        this.#expediteMutationPredecessors(lane, entry)
        this.#drainMutationLane(lane)
      })
    }

    return Promise.all(promises).then(() => undefined)
  }

  /**
   * Run one confirmed mutation without record-lane scheduling. This preserves the
   * transport behavior of deprecated `useMutation`: a caller may time out a hung
   * request and start another request for the same record. @internal
   */
  mutateConfirmedDirect(desc: MutationDescriptor): Promise<unknown> {
    this.#assertActive()
    const { serviceName, method } = desc
    const id = method === 'create' ? this.#peekId(desc.data) : desc.id
    const args = this.#buildMutationArgs(desc)
    const registration = this.#registerUnkeyedMutation({
      tracking: {
        serviceName,
        method,
        ...(id !== undefined ? { id } : {}),
        optimistic: false,
        args,
      },
      control: undefined,
      hold: attempt => this.#holdUnkeyed(desc, attempt),
      run: () => this.#adapter.mutate(serviceName, method, [...args]),
      hooks: {
        onSuccess: (item, { cause }) => this.#publishReply(desc, item, cause),
      },
    })
    return registration.promise
  }

  /**
   * The id contract for creates the cache shows before the server answers: every
   * optimistic item has an id, and the payload sends that same id — an explicit
   * `optimisticItem` is cache-only, so a payload without it lets the server assign
   * another and the optimistic row is never replaced.
   */
  #assertCreateIdentity(desc: CreateMutationDescriptor): void {
    const { serviceName } = desc
    const optimisticItem = resolveCreateOptimisticItem(desc)
    const items: unknown[] = Array.isArray(optimisticItem) ? optimisticItem : [optimisticItem]
    const payloads: unknown[] = Array.isArray(desc.data) ? desc.data : [desc.data]
    if (
      Array.isArray(optimisticItem) !== Array.isArray(desc.data) ||
      items.length !== payloads.length
    ) {
      throw new Error(
        `figbird: optimistic creates on "${serviceName}" need one optimistic item per created record`,
      )
    }
    if (items.some(item => this.#peekId(item) === undefined)) {
      throw new Error(
        `figbird: optimistic creates on "${serviceName}" need a client-generated id the ` +
          'server will accept (e.g. crypto.randomUUID()) — provide one in the data, or use ' +
          'a confirmed create to wait for the server-assigned id.',
      )
    }
    const mismatched = items.some((item, index) => {
      const payloadId = this.#peekId(payloads[index])
      return payloadId === undefined || entityKey(payloadId) !== entityKey(this.#peekId(item)!)
    })
    if (mismatched) {
      throw new Error(
        `figbird: optimistic creates on "${serviceName}" must send the optimistic item's id ` +
          'in the payload, so the server creates the record the cache already shows.',
      )
    }
  }

  /** Register a mutation with an optional transport scheduler. @internal */
  registerMutation(
    desc: MutationDescriptor,
    control?: ScheduledMutationControl,
  ): RegisteredMutation {
    this.#assertActive()
    const { method, optimistic } = desc
    const optimisticItem = method === 'create' ? resolveCreateOptimisticItem(desc) : undefined
    // For creates, track by the client-generated id — this is what lets
    // `useMutating({ id })` cover the create→navigate→act-before-ack window.
    const id = method !== 'create' ? desc.id : this.#peekId(optimisticItem)
    const isOptimistic = optimistic != null && optimistic !== false

    // The id contract: an optimistic create must carry a client-generated id the
    // server will accept. Identity is what everything downstream is built on —
    // React keys, realtime echo dedup, navigation, child-row foreign keys — and
    // an optimistic item without a real id has none. Confirmed creates
    // (non-optimistic) are the mode for server-assigned ids: await the create,
    // the server's item carries its identity.
    if (isOptimistic && method === 'create') this.#assertCreateIdentity(desc)

    const args = this.#buildMutationArgs(desc)

    // A stable id is the serialization key. Id-less confirmed creates and batch
    // creates keep the direct path because one request cannot belong to one entity
    // lane without a multi-key transaction primitive.
    if (id !== undefined && id !== null && !(method === 'create' && Array.isArray(desc.data))) {
      return this.#enqueueMutation(desc, id, isOptimistic, args, control)
    }

    // Every update, patch, and remove has an id and therefore took the lane path.
    // What remains is an id-less confirmed create or a batch create, neither of
    // which can be represented by one entity lane.
    if (method === 'create') return this.#mutateUnkeyedCreate(desc, args, isOptimistic, control)
    if (id === null) return this.#mutateUnkeyedCrud(desc, args, isOptimistic, control)
    throw new Error(`figbird: ${method} mutation is missing its entity id`)
  }

  #mutateUnkeyedCreate(
    desc: CreateMutationDescriptor,
    args: unknown[],
    optimistic: boolean,
    control?: ScheduledMutationControl,
  ): RegisteredMutation {
    const optimisticItem = optimistic
      ? this.#cache.replica(desc.serviceName).optimisticData(desc).data
      : undefined
    // A batch has no single lane. Publish its drafts as optimistic events
    // so rollback can never establish a server deletion in a projection.
    const project = (type: 'created' | 'removed', cause?: MutationTraceCause) => {
      if (!Array.isArray(optimisticItem)) return
      // A rollback can be part of its parent's still-open settlement.
      if (type === 'created') this.#applyReceivedEvents()
      const serviceName = desc.serviceName
      const replica = this.#cache.replica(serviceName)
      for (const item of optimisticItem) {
        const id = this.#peekId(item)
        if (id === undefined) continue
        const itemId = entityKey(id)
        const event: ProcessedProjectionEvent = {
          mode: 'optimistic',
          serviceName,
          type,
          itemId,
          item,
          previousItem: replica.getBase(itemId) ?? null,
          previousSource: replica.sourceOf(itemId),
          mutationLaneKey: this.#mutationLanes.keyFor(serviceName, id),
        }
        if (type === 'created') {
          if (!replica.stageBatchCreate(event)) continue
        } else {
          if (!replica.settleBatchCreate(itemId, item, 'rejected')) continue
          this.#mutationLanes.rebaseAfterRejectedCreate(serviceName, id)
        }
        this.#cache.project(event, false, cause)
      }
      this.#cache.flush()
    }
    let rolledBack = false
    const rollback = (cause?: MutationTraceCause) => {
      if (rolledBack) return
      rolledBack = true
      project('removed', cause)
    }
    return this.#registerUnkeyedMutation({
      tracking: {
        serviceName: desc.serviceName,
        method: desc.method,
        optimistic,
        args,
      },
      control,
      hold: attempt => this.#holdUnkeyed(desc, attempt, optimistic ? rollback : undefined),
      ...(optimistic
        ? {
            project: (cause?: MutationTraceCause) => project('created', cause),
          }
        : {}),
      run: () => this.#adapter.mutate(desc.serviceName, desc.method, [...args]),
      hooks: {
        // Apply the cache update before ending the tracker entry, so by the time a
        // `useMutating` subscriber sees "not busy" the data is already in the cache.
        onSuccess: (item, { cause }) => this.#publishReply(desc, item, cause, optimisticItem),
        onError: (_error, { mutationId, cause }) => {
          if (!optimistic) return
          rollback(cause)
          this.#telemetry.emit({
            kind: 'mutate:rollback',
            mutationId,
            ...(cause ? { traceId: cause.traceId } : {}),
            serviceName: desc.serviceName,
            method: desc.method,
          })
        },
      },
    })
  }

  #mutateUnkeyedCrud(
    desc: MutationDescriptor,
    args: unknown[],
    optimistic: boolean,
    control?: ScheduledMutationControl,
  ): RegisteredMutation {
    return this.#registerUnkeyedMutation({
      tracking: {
        serviceName: desc.serviceName,
        method: desc.method,
        optimistic,
        args,
      },
      control,
      hold: attempt => this.#holdUnkeyed(desc, attempt),
      run: () => this.#adapter.mutate(desc.serviceName, desc.method, [...args]),
      hooks: {
        onSuccess: (item, { cause }) => this.#publishReply(desc, item, cause),
      },
    })
  }

  /** Direct and bulk writes use the same reply contract as record lanes.
   * With no ID in the answer a server-assigned ID may be unknown to us. */
  #publishReply(
    desc: MutationDescriptor,
    item: unknown,
    cause?: TraceCause,
    drafts?: unknown,
  ): void {
    const items = Array.isArray(item) ? item : [item]
    // Only narrow the refresh to returned IDs if they account for the
    // whole batch. An omitted result can have a server-assigned ID.
    const batch = desc.method === 'create' && Array.isArray(desc.data) ? desc.data : undefined
    const returned = new Set<string>()
    const complete: unknown[] = []
    const partial: ItemId[] = []
    for (const row of items) {
      const id = this.#peekId(row)
      if (id === undefined) continue
      const key = entityKey(id)
      returned.add(key)
      if (needsMutationRead(desc, row, this.#peekId)) {
        partial.push(id)
        this.#cache
          .replica(desc.serviceName)
          .rememberReply(key, row, (current, next) => this.#adapter.isItemStale(current, next))
      } else complete.push(row)
    }
    if (complete.length) {
      this.#cache.ingest(
        desc.serviceName,
        { type: MUTATION_EVENT_TYPE[desc.method], item: complete },
        cause,
      )
    }
    const identified =
      returned.size > 0 &&
      returned.size === items.length &&
      (!batch ||
        (batch.length === returned.size &&
          batch.every(row => {
            const id = this.#peekId(row)
            return id === undefined || returned.has(entityKey(id))
          })))
    if (identified && !partial.length) return

    // Ingestion retires drafts for confirmed IDs. Preserve only the remaining
    // inputs for existing readers until verification.
    if (Array.isArray(drafts)) {
      const replica = this.#cache.replica(desc.serviceName)
      for (const draft of drafts) {
        const id = this.#peekId(draft)
        if (id !== undefined) replica.settleBatchCreate(entityKey(id), draft, 'accepted')
      }
    }
    this.#cache.invalidate(desc.serviceName, identified ? partial : undefined, cause)
  }

  /** Rebase against every update received before a write starts or settles. */
  #applyReceivedEvents(): void {
    this.#cache.flush()
  }

  /** Queue one keyed CRUD call behind earlier calls for the same service entity. */
  #enqueueMutation(
    desc: MutationDescriptor,
    id: ItemId,
    optimistic: boolean,
    args: unknown[],
    control?: ScheduledMutationControl,
  ): RegisteredMutation {
    this.#applyReceivedEvents()
    const lane = this.#mutationLanes.ensure(desc.serviceName, id)

    const entry: QueuedMutation = {
      desc,
      args,
      optimistic,
      attempt: new GatedMutationAttempt(control),
    }

    const tracked = this.#trackMutation(
      {
        serviceName: desc.serviceName,
        method: desc.method,
        id,
        optimistic,
        args,
      },
      () => entry.attempt.promise,
      {
        onSuccess: (item, { cause }) =>
          this.#settleQueuedMutation(lane, entry, { ok: true, item }, cause),
        onError: (error, { mutationId, cause }) => {
          this.#settleQueuedMutation(lane, entry, { ok: false, error }, cause)
          if (optimistic) {
            this.#telemetry.emit({
              kind: 'mutate:rollback',
              mutationId,
              ...(cause ? { traceId: cause.traceId } : {}),
              serviceName: desc.serviceName,
              method: desc.method,
              id,
            })
          }
        },
      },
    )

    if (tracked.cause) entry.cause = tracked.cause
    const write: ReferencingWrite = {
      attempt: entry.attempt,
      holds: new Map(),
      abort: (parent, lanes) =>
        this.#abortQueuedMutation(
          lane,
          entry,
          referenceFailed(`"${lane.serviceName}"/${String(lane.id)}`, parent),
          lanes,
        ),
    }
    const onReady = () => {
      this.#expediteMutationPredecessors(lane, entry)
      this.#drainMutationLane(lane)
    }
    // Hold first: projecting notifies observers, whose writes to this lane drain it.
    this.#awaitReferencedCreates(desc, write)
    this.#cache.project(this.#mutationLanes.enqueue(lane, entry), true, tracked.cause)
    entry.attempt.whenReady(onReady)
    this.#drainMutationLane(lane)
    return {
      promise: tracked.promise,
      tryUpdate: next => {
        if (!entry.attempt.pending) return false
        const projection = this.#mutationLanes.replaceTail(lane, entry, next)
        if (projection === undefined) return false
        entry.args = this.#buildMutationArgs(next)
        // Merged data can name a record that is still being created.
        if (this.#awaitReferencedCreates(next, write)) entry.attempt.whenReady(onReady)
        this.#cache.project(projection, true, tracked.cause)
        this.#telemetry.emit({
          kind: 'mutate:update',
          mutationId: tracked.mutationId,
          ...(tracked.cause ? { traceId: tracked.cause.traceId } : {}),
          serviceName: next.serviceName,
          method: next.method,
          id,
          optimistic,
          args: entry.args,
        })
        return true
      },
      cancel: error => this.#cancelQueuedMutation(lane, entry, error, tracked.cause),
    }
  }

  /**
   * Lanes run in parallel, so a write whose data references a record that is still
   * being created could reach the server first. It waits for that create, and is
   * rolled back with it when the create fails (see #abortReferencingWrites). Creates
   * in the write's own transaction commit with it instead. A coalesced patch is
   * checked again, and stops waiting for (and failing with) a create it no longer
   * names. Returns whether it added a wait. Waits cannot cycle: one is added only on
   * a create already queued, while nothing waits on the write yet (it is new, or a
   * patch at its lane's tail).
   */
  #awaitReferencedCreates(desc: MutationDescriptor, write: ReferencingWrite): boolean {
    const referenced = this.#referencedCreates(desc, write)
    let held = false
    for (const create of referenced) {
      if (write.holds.has(create)) continue
      create.referencedBy ??= new Set()
      create.referencedBy.add(write)
      write.holds.set(create, write.attempt.waitFor(create.attempt.promise))
      held = true
    }
    for (const [create, release] of write.holds) {
      if (referenced.has(create)) continue
      create.referencedBy?.delete(write)
      write.holds.delete(create)
      release()
    }
    return held
  }

  /** The pending creates a write's data names through the schema's direct `one` relations. */
  #referencedCreates(desc: MutationDescriptor, write: ReferencingWrite): Set<QueuedMutation> {
    const referenced = new Set<QueuedMutation>()
    if (desc.method === 'remove') return referenced
    const keys = this.#foreignKeys.get(desc.serviceName) ?? []
    for (const item of Array.isArray(desc.data) ? desc.data : [desc.data]) {
      if (!item || typeof item !== 'object') continue
      for (const { sourceField, destService } of keys) {
        const id = (item as Record<string, unknown>)[sourceField]
        if (typeof id !== 'string' && typeof id !== 'number') continue
        // Lanes key ids by entity key, so a route-string '10' finds the create of id 10.
        const parentLane = this.#mutationLanes.get(destService, id)
        const create = parentLane && this.#mutationLanes.pendingCreate(parentLane)
        if (!create) continue
        if (write.transaction && create.transaction === write.transaction) continue
        referenced.add(create)
      }
    }
    return referenced
  }

  /**
   * Unkeyed writes join no lane, so a failed reference cancels them outside its
   * settlement. `rollback` removes their optimistic rows at once, before that
   * settlement is flushed, so they never show without the parent.
   */
  #holdUnkeyed(
    desc: MutationDescriptor,
    attempt: GatedMutationAttempt,
    rollback?: () => void,
  ): void {
    this.#awaitReferencedCreates(desc, {
      attempt,
      holds: new Map(),
      abort: parent => {
        if (attempt.cancel(referenceFailed(`a ${desc.method} on "${desc.serviceName}"`, parent))) {
          rollback?.()
        }
      },
    })
  }

  /**
   * Abort the writes holding for a create that will not happen, into the same
   * `lanes` batch, so observers see the parent and its children leave together.
   */
  #abortReferencingWrites(
    lane: MutationLane,
    create: QueuedMutation,
    lanes: Set<MutationLane>,
  ): void {
    for (const write of create.referencedBy ?? []) write.abort(lane, lanes)
  }

  #abortQueuedMutation(
    lane: MutationLane,
    entry: QueuedMutation,
    error: Error,
    lanes: Set<MutationLane>,
  ): void {
    if (!entry.attempt.pending) return
    const settlement = this.#mutationLanes.abort(lane, entry, error)
    if (settlement) this.#applyLaneSettlement(lane, entry, { ok: false, error }, settlement, lanes)
    entry.attempt.cancel(error)
  }

  #drainMutationLane(lane: MutationLane): void {
    const pending = this.#mutationLanes.peekNext(lane)
    if (pending && !pending.attempt.ready) return

    const entry = this.#mutationLanes.takeNext(lane)
    if (!entry) {
      this.#releaseMutationLane(lane)
      return
    }
    if (entry.transaction) {
      entry.transaction.readyLaneKeys.add(lane.key)
      if (entry.transaction.readyLaneKeys.size === entry.transaction.entries.length) {
        this.#startTransaction(entry.transaction)
      }
      return
    }
    this.#mutationLanes.markInFlight(lane, entry)
    entry.attempt.start(() =>
      this.#runControlledAttempt(entry.attempt.control, () =>
        this.#adapter.mutate(lane.serviceName, entry.desc.method, [...entry.args]),
      ),
    )
  }

  #startTransaction(transaction: QueuedTransaction): void {
    if (transaction.status !== 'waiting') return
    transaction.status = 'running'
    for (const { lane, entry } of transaction.entries) {
      this.#mutationLanes.markInFlight(lane, entry)
    }

    const operations: AdapterTransactionOperation[] = transaction.entries.map(
      ({ lane, entry }) => ({
        serviceName: lane.serviceName,
        method: entry.desc.method,
        args: [...entry.args],
      }),
    )
    let transport: Promise<readonly unknown[]>
    try {
      transport = Promise.resolve(this.#adapter.transaction!(operations))
    } catch (error) {
      transport = Promise.reject(error)
    }

    const checked = transport.then(results => {
      if (!Array.isArray(results) || results.length !== transaction.entries.length) {
        throw new Error(
          `figbird: adapter transaction returned ${Array.isArray(results) ? results.length : 'an invalid number of'} results for ${transaction.entries.length} operations`,
        )
      }
      return results
    })
    const settled = checked.then(
      results => {
        this.#settleTransaction(transaction, { ok: true, results })
        return results
      },
      (err: unknown) => {
        const error = normalizeError(err)
        this.#settleTransaction(transaction, { ok: false, error })
        throw error
      },
    )

    transaction.entries.forEach(({ entry }, index) => {
      entry.attempt.start(() => settled.then(results => results[index]))
    })
  }

  #abortTransaction(transaction: QueuedTransaction, error: Error, lanes: Set<MutationLane>): void {
    if (transaction.status !== 'waiting') return
    transaction.status = 'aborted'

    for (const { lane, entry } of transaction.entries) {
      const outcome = { ok: false, error } as const
      const settlement = this.#mutationLanes.abort(lane, entry, error)
      if (settlement) {
        this.#applyLaneSettlement(lane, entry, outcome, settlement, lanes)
      }
      entry.attempt.cancel(error)
      this.#abortReferencingWrites(lane, entry, lanes)
    }
  }

  #settleTransaction(
    transaction: QueuedTransaction,
    outcome: { ok: true; results: readonly unknown[] } | { ok: false; error: Error },
  ): void {
    if (transaction.status !== 'running') return
    this.#applyReceivedEvents()
    transaction.status = 'settled'
    const lanes = new Set<MutationLane>()
    transaction.entries.forEach(({ lane, entry }, index) => {
      const entryOutcome = outcome.ok
        ? ({ ok: true, item: outcome.results[index] } as const)
        : ({ ok: false, error: outcome.error } as const)
      const settlement = this.#mutationLanes.settle(lane, entry, entryOutcome)
      if (!settlement) return
      this.#applyLaneSettlement(lane, entry, entryOutcome, settlement, lanes)
    })

    // Success and rollback are each one observer-visible cache transition across services.
    this.#finishLaneSettlements(lanes)
  }

  #expediteMutationPredecessors(lane: MutationLane, entry: QueuedMutation): void {
    for (const predecessor of this.#mutationLanes.predecessors(lane, entry)) {
      const control = predecessor.attempt.control
      if (predecessor.attempt.pending && control && !control.isReady()) control.expedite()
    }
  }

  async #runControlledAttempt(
    control: ScheduledMutationControl | undefined,
    run: () => Promise<unknown>,
  ): Promise<unknown> {
    let attempt = 0
    while (true) {
      attempt += 1
      control?.onAttemptStart()
      try {
        return await run()
      } catch (error) {
        const normalized = normalizeError(error)
        if (!control || (await control.onAttemptFailure(normalized, attempt)) === 'discard') {
          throw normalized
        }
      }
    }
  }

  #cancelQueuedMutation(
    lane: MutationLane,
    entry: QueuedMutation,
    error: Error,
    cause?: TraceCause,
  ): void {
    if (!entry.attempt.cancel(error)) return
    this.#applyReceivedEvents()
    const lanes = new Set([lane])
    const settlement = this.#mutationLanes.abort(lane, entry, error)
    if (settlement) {
      this.#applyLaneSettlement(lane, entry, { ok: false, error }, settlement, lanes, cause)
    } else {
      this.#abortReferencingWrites(lane, entry, lanes)
    }
    this.#finishLaneSettlements(lanes)
  }

  #settleQueuedMutation(
    lane: MutationLane,
    entry: QueuedMutation,
    outcome: { ok: true; item: unknown } | { ok: false; error: Error },
    cause?: TraceCause,
  ): void {
    this.#applyReceivedEvents()
    const settlement = this.#mutationLanes.settle(lane, entry, outcome)
    if (!settlement) return

    const lanes = new Set<MutationLane>()
    this.#applyLaneSettlement(lane, entry, outcome, settlement, lanes, cause)
    this.#finishLaneSettlements(lanes)
  }

  #applyLaneSettlement(
    lane: MutationLane,
    entry: QueuedMutation,
    outcome: MutationOutcome,
    settlement: LaneSettlement<QueuedMutation>,
    lanes: Set<MutationLane>,
    cause: TraceCause | undefined = entry.cause,
  ): void {
    lanes.add(lane)

    this.#cache.settle(settlement, cause)

    this.#cancelSettledDependants(lane, entry, outcome, settlement.cancelled, lanes)
    if (!outcome.ok) this.#abortReferencingWrites(lane, entry, lanes)
  }

  #finishLaneSettlements(lanes: ReadonlySet<MutationLane>): void {
    try {
      this.#cache.flush()
    } finally {
      for (const lane of lanes) this.#drainMutationLane(lane)
    }
  }

  #cancelSettledDependants(
    lane: MutationLane,
    entry: QueuedMutation,
    outcome: { ok: true; item: unknown } | { ok: false; error: Error },
    cancelled: readonly QueuedMutation[],
    lanes: Set<MutationLane>,
  ): void {
    if (cancelled.length === 0) return
    const reason = outcome.ok
      ? 'because the record was removed'
      : entry.desc.method === 'create'
        ? 'because its create mutation failed'
        : 'because the preceding remove mutation failed'
    for (const queued of cancelled) {
      if (queued.transaction) {
        this.#abortTransaction(
          queued.transaction,
          new MutationSupersededError(
            `figbird: cancelled transaction for "${lane.serviceName}"/${String(lane.id)} ${reason}`,
          ),
          lanes,
        )
        continue
      }
      queued.attempt.cancel(
        new MutationSupersededError(
          `figbird: cancelled queued mutations for "${lane.serviceName}"/${String(lane.id)} ${reason}`,
        ),
      )
      this.#abortReferencingWrites(lane, queued, lanes)
    }
  }

  #releaseMutationLane(lane: MutationLane): void {
    const effects = this.#mutationLanes.release(lane)
    if (!effects) return

    this.#cache.release(effects)
  }

  /**
   * Call a custom (non-CRUD) service method — the mutation path for everything
   * beyond create/update/patch/remove (`archive`, `sendReminder`, ...). The result
   * shape is unknown to figbird, so no cache update is applied; the call still
   * flows through the mutation tracker and the `mutate:*` observability events so
   * `useMutating` and devtools see it. No `id` is recorded — custom method args
   * are positional and opaque.
   */
  call(serviceName: string, method: string, args: unknown[]): Promise<unknown> {
    return this.registerCall(serviceName, method, args).promise
  }

  /** Register a custom method call with an optional transport scheduler. @internal */
  registerCall(
    serviceName: string,
    method: string,
    args: unknown[],
    control?: ScheduledMutationControl,
  ): RegisteredMutation {
    return this.#registerUnkeyedMutation({
      tracking: { serviceName, method, optimistic: false, args },
      control,
      run: () => this.#adapter.mutate(serviceName, method, args),
    })
  }

  #registerUnkeyedMutation({
    tracking,
    control,
    hold,
    project,
    run,
    hooks,
  }: {
    tracking: MutationTrackingEntry
    control: ScheduledMutationControl | undefined
    /** Hold the attempt for other writes before it can start. */
    hold?: (attempt: GatedMutationAttempt) => void
    project?: (cause?: MutationTraceCause) => void
    run: () => Promise<unknown>
    hooks?: MutationTrackingHooks<unknown>
  }): RegisteredMutation {
    const attempt = new GatedMutationAttempt(control)
    hold?.(attempt)
    const tracked = this.#trackMutation(
      tracking,
      ({ cause }) => {
        project?.(cause)
        return attempt.promise
      },
      hooks,
    )

    const start = () => {
      attempt.start(() => this.#runControlledAttempt(control, run))
    }
    attempt.whenReady(start)

    return {
      promise: tracked.promise,
      tryUpdate: () => false,
      cancel: error => void attempt.cancel(error),
    }
  }

  /**
   * Shared mutation tracking around a promise that owns projection and transport.
   * The tracker entry is
   * registered synchronously — not via the deferred events channel — so
   * `figbird.mutating` snapshots are correct at any moment (see MutationTracker),
   * and it registers *before* `run()` so an optimistic apply never notifies
   * subscribers while the tracker still reads "not busy". On settle, the
   * `onSuccess`/`onError` hooks fire before the tracker entry ends, so by the time
   * a `useMutating` subscriber sees "not busy" the cache already reflects the
   * outcome. Errors are normalized to `Error` and rethrown.
   */
  #trackMutation<T>(
    entry: MutationTrackingEntry,
    run: (context: MutationTrackingContext) => Promise<T>,
    hooks?: MutationTrackingHooks<T>,
  ): TrackedMutation<T> {
    this.#assertActive()
    const { serviceName, method, id, optimistic, args } = entry
    const idField = id !== undefined ? { id } : {}
    const startedAt = Date.now()
    const mutationId = this.#mutations.start({ serviceName, method, ...idField })
    const cause = this.#telemetry.mutationCause(mutationId) as MutationTraceCause | undefined
    const context: MutationTrackingContext = { mutationId, ...(cause ? { cause } : {}) }
    this.#telemetry.emit({
      kind: 'mutate:start',
      mutationId,
      ...(cause ? { traceId: cause.traceId } : {}),
      serviceName,
      method,
      ...idField,
      optimistic,
      args,
    })
    const finish = (apply: () => void) => {
      try {
        apply()
        this.#cache.prune(serviceName)
      } finally {
        this.#mutations.end(mutationId)
      }
    }
    const promise = run(context).then(
      result => {
        finish(() => hooks?.onSuccess?.(result, context))
        this.#telemetry.emit({
          kind: 'mutate:end',
          mutationId,
          ...(cause ? { traceId: cause.traceId } : {}),
          serviceName,
          method,
          durationMs: Date.now() - startedAt,
          ...idField,
          optimistic,
        })
        return result
      },
      (err: unknown) => {
        const error = normalizeError(err)
        finish(() => hooks?.onError?.(error, context))
        this.#telemetry.emit({
          kind: 'mutate:error',
          mutationId,
          ...(cause ? { traceId: cause.traceId } : {}),
          serviceName,
          method,
          durationMs: Date.now() - startedAt,
          error,
          ...idField,
          optimistic,
        })
        throw error
      },
    )
    return { mutationId, ...(cause ? { cause } : {}), promise }
  }

  /** Warn-free id read — presence checks on payloads that may lack ids. */
  readonly #peekId = (item: unknown): ItemId | undefined => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined
    return this.#adapter.getId(item)
  }

  #buildMutationArgs(desc: MutationDescriptor): unknown[] {
    switch (desc.method) {
      case 'create':
        return desc.params !== undefined ? [desc.data, desc.params] : [desc.data]
      case 'update':
      case 'patch':
        return desc.params !== undefined ? [desc.id, desc.data, desc.params] : [desc.id, desc.data]
      case 'remove':
        return desc.params !== undefined ? [desc.id, desc.params] : [desc.id]
    }
  }
}
