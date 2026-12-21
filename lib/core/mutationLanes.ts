import {
  entityKey,
  isIdOnlyPayload,
  queryOfParams,
  type EventType,
  type ItemId,
  type MutationDescriptor,
  type ProcessedProjectionEvent,
  type ProcessedServerEvent,
  type TraceCause,
} from './queryTypes.js'
import { sameValue } from './valueEquality.js'
import type { EntityReplica } from './entityReplica.js'

export interface MutationLaneEntry {
  desc: MutationDescriptor
  optimistic: boolean
  cause?: TraceCause
}

/** Opaque identity for a lane; mutable lane state stays inside MutationLanes. */
export interface MutationLane {
  readonly key: string
  readonly serviceName: string
  readonly id: ItemId
}

interface MutationLaneState<TEntry extends MutationLaneEntry> extends MutationLane {
  lastPresent: unknown | null
  entries: TEntry[]
  running: boolean
  /** Confirmed row and rollback point at dispatch. Null while waiting for transport, including transaction peers. */
  inFlight: { confirmed: unknown; base: unknown; sentAt: number } | null
  /** The running entry during which realtime reported the row removed. */
  removedDuring: TEntry | undefined
  hiddenMembers: NonNullable<ProcessedProjectionEvent['hiddenMembers']>
  deferredQueryIds: Set<string>
  deferredProjection: ProcessedProjectionEvent | null
}

export type MutationOutcome = { ok: true; item: unknown } | { ok: false; error: Error }

/** A write may succeed without returning an ordinary record. Keep the
 * transport result for its caller and recheck the cache independently. */
export function needsMutationRead(
  desc: MutationDescriptor,
  item: unknown,
  getId: (item: unknown) => ItemId | undefined,
): boolean {
  if (desc.method === 'remove') return false
  return (
    getId(item) === undefined ||
    isIdOnlyPayload(item) ||
    Object.values(queryOfParams(desc.params) ?? {}).some(value => value !== undefined)
  )
}

export interface LaneSettlement<TEntry extends MutationLaneEntry> {
  visibleEvent: ProcessedServerEvent | ProcessedProjectionEvent | null
  recheck?: { serviceName: string; itemId: ReturnType<typeof entityKey> }
  cancelled: TEntry[]
  authoritativeEvent: ProcessedServerEvent | null
}

export interface ReleasedLaneEffects {
  projection: ProcessedProjectionEvent | null
  queryIds: ReadonlySet<string>
}

/** Orders writes and tracks their transport and settlement. Row values live in EntityReplica. */
export class MutationLanes<TEntry extends MutationLaneEntry> {
  readonly #lanes = new Map<string, MutationLaneState<TEntry>>()
  readonly #getId: (item: unknown) => ItemId | undefined
  readonly #isItemStale: (current: unknown, next: unknown) => boolean
  readonly #replica: (serviceName: string) => EntityReplica
  // A create during a delete always requires a read. Only a distinct, still
  // present replacement can keep subsequent edits alive across that delete.
  readonly #recreations = new WeakMap<TEntry, { prior: Set<TEntry>; item: unknown } | null>()
  readonly #projectedEntries = new WeakSet<TEntry>()

  constructor(
    replica: (serviceName: string) => EntityReplica,
    getId: (item: unknown) => ItemId | undefined,
    isItemStale: (current: unknown, next: unknown) => boolean,
  ) {
    this.#replica = replica
    this.#getId = getId
    this.#isItemStale = isItemStale
  }

  get(serviceName: string, id: ItemId): MutationLane | undefined {
    return this.#lanes.get(this.keyFor(serviceName, id))
  }

  /** A rejected batch removes the base of any overlapping patch. */
  rebaseAfterRejectedCreate(serviceName: string, id: ItemId): void {
    const lane = this.#lanes.get(this.keyFor(serviceName, id))
    if (!lane) return
    lane.lastPresent =
      this.#replica(serviceName).project(entityKey(id), lane.entries, this.#getId) ?? null
  }

  hasOptimisticCreate(serviceName: string, id: ItemId): boolean {
    return (
      this.#lanes
        .get(this.keyFor(serviceName, id))
        ?.entries.some(entry => entry.optimistic && entry.desc.method === 'create') ?? false
    )
  }

  /** The lane's last queued or in-flight create. */
  pendingCreate(lane: MutationLane): TEntry | undefined {
    return [...this.#require(lane).entries].reverse().find(entry => entry.desc.method === 'create')
  }

  ensure(serviceName: string, id: ItemId): MutationLane {
    const key = this.keyFor(serviceName, id)
    let lane = this.#lanes.get(key)
    if (lane) return lane

    const cached = this.#replica(serviceName).getBase(entityKey(id))
    lane = {
      key,
      serviceName,
      id,
      lastPresent: cached ?? null,
      entries: [],
      running: false,
      inFlight: null,
      hiddenMembers: new WeakMap(),
      deferredQueryIds: new Set(),
      deferredProjection: null,
      removedDuring: undefined,
    }
    this.#lanes.set(key, lane)
    return lane
  }

  enqueue(lane: MutationLane, entry: TEntry): ProcessedProjectionEvent | null {
    const state = this.#require(lane)
    state.entries.push(entry)
    const change = this.#reproject(
      state,
      this.#replica(state.serviceName).getProjected(entityKey(state.id)),
    )
    if (entry.optimistic && change) {
      this.#projectedEntries.add(entry)
    }
    return change
  }

  peekNext(lane: MutationLane): TEntry | undefined {
    return this.#require(lane).entries[0]
  }

  predecessors(lane: MutationLane, entry: TEntry): readonly TEntry[] {
    const state = this.#require(lane)
    const index = state.entries.indexOf(entry)
    return index <= 0 ? [] : state.entries.slice(0, index)
  }

  replaceTail(
    lane: MutationLane,
    entry: TEntry,
    desc: MutationDescriptor,
  ): ProcessedProjectionEvent | null | undefined {
    const state = this.#require(lane)
    if (state.entries.at(-1) !== entry) return undefined
    entry.desc = desc
    const change = this.#reproject(
      state,
      this.#replica(state.serviceName).getProjected(entityKey(state.id)),
    )
    if (entry.optimistic && change) {
      this.#projectedEntries.add(entry)
    }
    return change
  }

  takeNext(lane: MutationLane): TEntry | undefined {
    const state = this.#require(lane)
    if (state.running) return undefined
    const entry = state.entries[0]
    if (entry) state.running = true
    return entry
  }

  /** Mark the head entry as having actually started transport (not merely waiting on peer transaction lanes). */
  markInFlight(lane: MutationLane, entry: TEntry): void {
    const state = this.#lanes.get(lane.key)
    if (state === lane && state.entries[0] === entry && state.running) {
      const replica = this.#replica(state.serviceName)
      const key = entityKey(state.id)
      state.inFlight = {
        confirmed: replica.getSynced(key),
        base: replica.getBase(key),
        sentAt: replica.stamp(),
      }
    }
  }

  settle(
    lane: MutationLane,
    entry: TEntry,
    outcome: MutationOutcome,
  ): LaneSettlement<TEntry> | null {
    return this.#complete(lane, entry, outcome)
  }

  /**
   * Remove an entry that will never reach the adapter while preserving the
   * create/remove lifetime rules that apply to an ordinary failed mutation.
   */
  abort(lane: MutationLane, entry: TEntry, error: Error): LaneSettlement<TEntry> | null {
    return this.#complete(lane, entry, { ok: false, error })
  }

  #complete(
    lane: MutationLane,
    entry: TEntry,
    outcome: MutationOutcome,
  ): LaneSettlement<TEntry> | null {
    const state = this.#lanes.get(lane.key)
    if (state !== lane) return null
    const index = state.entries.indexOf(entry)
    // Cancelled dependants reject their gates after the lane has forgotten them.
    if (index === -1) return null

    const inFlight = index === 0 ? state.inFlight : null
    state.entries.splice(index, 1)
    if (index === 0) {
      state.running = false
      state.inFlight = null
    }

    const recreation = this.#recreations.get(entry)
    const replica = this.#replica(state.serviceName)
    const key = entityKey(state.id)
    const previousItem = replica.getSynced(key) ?? null
    const removedDuring = state.removedDuring === entry
    if (removedDuring) state.removedDuring = undefined
    // A selected reply can order the write against a full row without
    // supplying any of that row's fields.
    const reply = outcome.ok ? outcome.item : null
    const partial = outcome.ok && needsMutationRead(entry.desc, reply, this.#getId)
    const replyId = partial && reply != null ? this.#getId(reply) : undefined
    const selected = replyId !== undefined && entityKey(replyId) === key && !isIdOnlyPayload(reply)
    const comparable = previousItem !== null && reply != null && (!partial || selected)
    const older =
      (comparable && this.#isItemStale(previousItem, reply)) ||
      (!partial &&
        reply != null &&
        entry.desc.method !== 'remove' &&
        replica.predatesAcceptedWrite(key, reply, this.#isItemStale))
    // A conflicting event can change the row or just invalidate it. Even
    // a reply matching our own echo cannot settle a later invalidation.
    const ambiguous =
      !partial &&
      comparable &&
      !older &&
      !removedDuring &&
      entry.desc.method !== 'remove' &&
      inFlight !== null &&
      (replica.pendingInvalidation(key) > inFlight.sentAt ||
        (!sameValue(inFlight.confirmed, previousItem) &&
          !this.#isItemStale(reply, previousItem) &&
          !sameValue(previousItem, reply)))
    if (ambiguous) replica.invalidateRow(key)
    const replaced = previousItem !== null && (removedDuring || older || recreation != null)
    let cancelled: TEntry[] = []
    if (!outcome.ok && entry.desc.method === 'create') {
      cancelled = state.entries.splice(index)
    } else if (!outcome.ok && entry.desc.method === 'remove') {
      const nextCreate = state.entries.findIndex(
        (queued, queuedIndex) => queuedIndex >= index && queued.desc.method === 'create',
      )
      if (nextCreate !== -1) cancelled = state.entries.splice(nextCreate)
    } else if (outcome.ok && entry.desc.method === 'remove') {
      const nextLifetime = state.entries.findIndex(
        (queued, queuedIndex) =>
          queuedIndex >= index &&
          (queued.desc.method === 'create' ||
            (recreation != null && !recreation.prior.has(queued))),
      )
      const end = nextLifetime === -1 ? state.entries.length : nextLifetime
      cancelled = state.entries.splice(index, end - index)
    }
    let authoritativeEvent: ProcessedServerEvent | null = null

    const hadOverlay = replica.hasOverlay(key)
    const previous = replica.getProjected(key)
    const previousSource = replica.sourceOf(key)
    const superseded =
      entry.desc.method === 'remove' ? replaced : removedDuring || older || ambiguous
    // A create might also be an old echo, and clocks can restart with an ID.
    // Confirm membership from the server after settling the delete.
    const recheck =
      (partial && !removedDuring) ||
      ambiguous ||
      (outcome.ok && entry.desc.method === 'remove' && (recreation !== undefined || replaced))

    if (outcome.ok && !superseded) {
      if (partial) {
        if (selected) replica.rememberReply(key, reply, this.#isItemStale)
        if (entry.optimistic) {
          // Only fall back to comparing overlapping fields when the
          // confirmed row could be an echo of this write.
          const newer = comparable && this.#isItemStale(reply, previousItem)
          replica.acknowledgeWrite(key, entry.desc, this.#getId, newer ? null : inFlight)
        }
        replica.invalidateRow(key)
      } else {
        const type = MUTATION_EVENT_TYPE[entry.desc.method]
        const eventItem = entry.desc.method === 'remove' ? (reply ?? state.lastPresent) : reply
        if (type === 'removed') replica.forget(key)
        else replica.writeSynced(key, eventItem)
        authoritativeEvent = {
          ...(type === 'removed' ? { removedAt: replica.stamp() } : {}),
          mode: 'server',
          source: 'mutation',
          serviceName: state.serviceName,
          type,
          item: eventItem,
          previousItem,
          itemId: key,
          previousSource,
          ...(entry.cause === undefined ? {} : { cause: entry.cause }),
        }
      }
    }

    // Transport order alone never makes a confirmed write speculative. Publish
    // each acknowledgement even when another confirmed write is queued.
    let visibleEvent: LaneSettlement<TEntry>['visibleEvent']
    if (!hadOverlay) {
      visibleEvent = authoritativeEvent
      const current = replica.getSynced(key)
      if (current !== undefined) state.lastPresent = current
    } else {
      visibleEvent = this.#reproject(state, previous, authoritativeEvent, entry)
      // A patch without a cached base can have no visible optimistic value.
      // Its first visible row is still a patch, never proof of a new member.
      if (
        authoritativeEvent &&
        previous == null &&
        !state.entries.length &&
        !this.#projectedEntries.has(entry)
      ) {
        visibleEvent = authoritativeEvent
      }
    }
    return {
      visibleEvent,
      cancelled,
      authoritativeEvent,
      ...(recheck ? { recheck: { serviceName: state.serviceName, itemId: key } } : {}),
    }
  }

  /** A server change retains its origin even when pending edits mask some of its fields. */
  rebase(event: ProcessedServerEvent, previous: unknown): ProcessedServerEvent | null {
    if (this.#lanes.size === 0) return event
    const state = this.#lanes.get(this.keyFor(event.serviceName, event.itemId))
    if (!state) return event
    // Patches and updates target an existing row even when it was never cached.
    // During a create, a removal with no confirmed row can echo the prior lifetime.
    const head = state.entries[0]
    if (head?.desc.method === 'remove' && state.inFlight && event.source === 'realtime') {
      const present = this.#recreations.get(head)
      if (event.type === 'removed' && present) this.#recreations.set(head, null)
      if (event.type === 'created') {
        // A late duplicate is evidence for verification, never a new queue boundary.
        if (event.membershipOnly || sameValue(event.item, present?.item ?? event.previousItem)) {
          if (present === undefined) this.#recreations.set(head, null)
        } else {
          this.#recreations.set(head, { prior: new Set(state.entries), item: event.item })
        }
      }
    }
    if (
      event.type === 'removed' &&
      state.inFlight &&
      head &&
      (head.desc.method !== 'create' || event.previousItem !== null)
    ) {
      state.removedDuring = head
    }
    const replica = this.#replica(event.serviceName)
    if (!replica.hasOverlay(event.itemId)) {
      if (event.type !== 'removed') state.lastPresent = event.item
      return event
    }
    const next = replica.project(event.itemId, state.entries, this.#getId)
    if (next !== undefined) state.lastPresent = next
    // A server-owned result may be the only copy. With no previous row to
    // project, no optimistic change has scheduled its refresh.
    if (next === undefined && previous == null)
      return event.type === 'removed' && state.lastPresent == null ? event : null
    if (next === previous && !event.membershipOnly) return null
    return {
      ...event,
      type: next === undefined ? 'removed' : event.type === 'removed' ? 'patched' : event.type,
      item: next ?? previous,
      previousItem: previous ?? null,
    }
  }

  /** A refresh already planned for the last acknowledgement also satisfies
   * that row's deferred refresh. Later writes still need their own check. */
  rechecking(serviceName: string, id: ItemId, queryId: string): void {
    const state = this.#lanes.get(this.keyFor(serviceName, id))
    if (state && !state.entries.length) state.deferredQueryIds.delete(queryId)
  }

  deferQueryIds(laneKey: string, queryIds: Iterable<string>): boolean {
    const lane = this.#lanes.get(laneKey)
    if (!lane) return false
    for (const queryId of queryIds) lane.deferredQueryIds.add(queryId)
    return true
  }

  deferProjection(laneKey: string, event: ProcessedProjectionEvent): boolean {
    const lane = this.#lanes.get(laneKey)
    if (!lane) return false
    const first = lane.deferredProjection
    if (!first) {
      lane.deferredProjection = event
      return true
    }

    // A typing burst can produce hundreds of projections. Relational consumers
    // need one cumulative transition when the lane drains, not the full history.
    lane.deferredProjection = {
      ...event,
      type:
        event.type === 'removed' ? 'removed' : first.previousItem === null ? 'created' : 'patched',
      previousItem: first.previousItem,
    }
    return true
  }

  release(lane: MutationLane): ReleasedLaneEffects | null {
    const state = this.#require(lane)
    if (state.running || state.entries.length > 0) return null
    this.#lanes.delete(state.key)
    return {
      projection: state.deferredProjection,
      queryIds: state.deferredQueryIds,
    }
  }

  overlayEvents(serviceName: string): ProcessedProjectionEvent[] {
    const events: ProcessedProjectionEvent[] = []
    for (const lane of this.#lanes.values()) {
      if (lane.serviceName !== serviceName || !lane.entries.some(entry => entry.optimistic))
        continue
      const replica = this.#replica(serviceName)
      const itemId = entityKey(lane.id)
      const previousItem = replica.getSynced(itemId) ?? null
      const visible = replica.getProjected(itemId)
      const cause = [...lane.entries].reverse().find(entry => entry.optimistic)?.cause
      const item = visible ?? lane.lastPresent
      if (item == null) continue
      events.push({
        mode: 'optimistic',
        serviceName,
        type: this.#projectionType(lane, previousItem, visible),
        item,
        previousItem,
        previousSource: replica.sourceOf(itemId),
        itemId,
        mutationLaneKey: lane.key,
        hiddenMembers: lane.hiddenMembers,
        ...(previousItem == null ? {} : { confirmedItem: previousItem }),
        ...(cause === undefined ? {} : { cause }),
      })
    }
    return events
  }

  /** An update carrying an ID can project an uncached row. Reserve "created"
   * for an actual create or the return of a previously hidden confirmed row. */
  #projectionType(
    lane: MutationLane,
    previous: unknown,
    next: unknown,
    restoring = false,
  ): EventType {
    if (next === undefined) return 'removed'
    if (previous != null) return 'patched'
    return restoring || this.hasOptimisticCreate(lane.serviceName, lane.id) ? 'created' : 'patched'
  }

  #reproject(
    state: MutationLaneState<TEntry>,
    previous: unknown,
    confirmed: ProcessedServerEvent | null = null,
    settled?: TEntry,
  ): ProcessedProjectionEvent | null {
    const { serviceName, id, key: mutationLaneKey } = state
    const itemId = entityKey(id)
    const replica = this.#replica(serviceName)
    const next = replica.project(itemId, state.entries, this.#getId)
    if (next !== undefined) state.lastPresent = next
    if (previous === next) return null
    // The base before the reply lets lists check whether a join is proven.
    // Only undoing a removal can restore a row. A detail arriving mid-patch
    // can supply the base without making the patch a creation.
    const confirmedItem = confirmed ? confirmed.previousItem : replica.getSynced(itemId)
    const type = this.#projectionType(
      state,
      previous,
      next,
      confirmed?.type === 'created' ||
        (settled?.desc.method === 'remove' && !confirmed && this.#projectedEntries.has(settled)),
    )
    return {
      mode: 'optimistic',
      serviceName,
      itemId,
      mutationLaneKey,
      hiddenMembers: state.hiddenMembers,
      type,
      previousItem: previous ?? null,
      item: next ?? previous,
      previousSource: confirmed?.previousSource ?? replica.sourceOf(itemId),
      ...(confirmedItem == null ? {} : { confirmedItem }),
    }
  }

  #require(lane: MutationLane): MutationLaneState<TEntry> {
    const state = this.#lanes.get(lane.key)
    if (state !== lane) throw new Error(`figbird: inactive mutation lane ${lane.key}`)
    return state
  }

  keyFor(serviceName: string, id: ItemId): string {
    return JSON.stringify([serviceName, entityKey(id)])
  }
}

export const MUTATION_EVENT_TYPE = {
  create: 'created',
  update: 'updated',
  patch: 'patched',
  remove: 'removed',
} as const satisfies Record<MutationDescriptor['method'], EventType>
