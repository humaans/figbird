import {
  entityKey,
  isIdOnlyPayload,
  queryOfParams,
  type EntityKey,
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
  entries: TEntry[]
  running: boolean
  /** Confirmed row at dispatch. Null while waiting for transport, including transaction peers. */
  inFlight: { confirmed: unknown; sentAt: number } | null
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
  /** What the server confirmed. */
  confirmed: ProcessedServerEvent | null
  /** How the row on screen changed. */
  projection: ProcessedProjectionEvent | null
  /** The reply doesn't say what the server holds now. */
  recheck?: { serviceName: string; itemId: EntityKey }
  cancelled: TEntry[]
}

/** Orders writes and tracks their transport and settlement. Row values live in EntityReplica. */
export class MutationLanes<TEntry extends MutationLaneEntry> {
  readonly #lanes = new Map<string, MutationLaneState<TEntry>>()
  readonly #getId: (item: unknown) => ItemId | undefined
  readonly #isItemStale: (current: unknown, next: unknown) => boolean
  readonly #replica: (serviceName: string) => EntityReplica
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

    lane = { key, serviceName, id, entries: [], running: false, inFlight: null }
    this.#lanes.set(key, lane)
    return lane
  }

  enqueue(lane: MutationLane, entry: TEntry): ProcessedProjectionEvent | null {
    const state = this.#require(lane)
    state.entries.push(entry)
    return this.reproject(state.serviceName, entityKey(state.id))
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
    return this.reproject(state.serviceName, entityKey(state.id))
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
        sentAt: replica.stamp(),
      }
    }
  }

  /**
   * Take a finished entry off its lane and learn what its reply proves. An entry that
   * never reached the adapter ends the same way as one the server rejected.
   */
  settle(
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

    // Edits of a record end with it. Edits after a later create belong to a new one.
    const { method } = entry.desc
    let cancelled: TEntry[] = []
    const create = state.entries.findIndex(
      (queued, at) => at >= index && queued.desc.method === 'create',
    )
    const nextCreate = create === -1 ? state.entries.length : create
    if (!outcome.ok && method === 'create') cancelled = state.entries.splice(index)
    else if (!outcome.ok && method === 'remove') cancelled = state.entries.splice(nextCreate)
    else if (outcome.ok && method === 'remove')
      cancelled = state.entries.splice(index, nextCreate - index)

    const { serviceName } = state
    const key = entityKey(state.id)
    const replica = this.#replica(serviceName)
    const previous = replica.getProjected(key)
    let confirmed: ProcessedServerEvent | null = null
    let recheck = false
    const disputed = inFlight !== null && replica.pendingInvalidation(key) > inFlight.sentAt
    if (outcome.ok) {
      const { item: reply } = outcome
      const known = replica.getSynced(key)
      const replyId = this.#getId(reply)
      const own = replyId !== undefined && entityKey(replyId) === key
      const changed =
        inFlight !== null &&
        !sameValue(inFlight.confirmed, known) &&
        replica.mayShowWrite(key, inFlight.sentAt)
      if (needsMutationRead(entry.desc, reply, this.#getId)) {
        // Keep showing the accepted edit until a later read has the whole row.
        if (own) replica.rememberReply(key, reply, this.#isItemStale)
        // A row that arrived meanwhile may already hold it, unless the reply is newer.
        if (entry.optimistic && (!changed || (own && this.#isItemStale(reply, known))))
          replica.acknowledgeWrite(key, entry.desc, this.#getId)
        replica.invalidateRow(key)
        recheck = true
      } else {
        const item = own && !isIdOnlyPayload(reply) ? reply : replica.getBase(key)
        const result = replica.applyEvent(
          {
            mode: 'server',
            source: 'mutation',
            serviceName,
            type: MUTATION_EVENT_TYPE[method],
            item: item ?? null,
            changed,
            ...(entry.cause === undefined ? {} : { cause: entry.cause }),
          },
          key,
          this.#isItemStale,
        )
        if (result === 'unsure') recheck = true
        else confirmed = result
        // Someone else may have created the record again while we removed it.
        if (method === 'remove' && known !== undefined && changed) recheck = true
      }
      // A reply can't settle an event we couldn't place while the write was out.
      if (disputed && known !== undefined) {
        replica.invalidateRow(key)
        recheck = true
      }
    }
    return {
      confirmed,
      projection: this.reproject(serviceName, key, previous),
      cancelled,
      ...(recheck ? { recheck: { serviceName, itemId: key } } : {}),
    }
  }

  /** Put a record's pending edits on top of its confirmed row again. */
  reproject(
    serviceName: string,
    itemId: EntityKey,
    previous = this.#replica(serviceName).getProjected(itemId),
  ): ProcessedProjectionEvent | null {
    const replica = this.#replica(serviceName)
    const lane = this.#lanes.get(this.keyFor(serviceName, itemId))
    const edited = replica.hasOverlay(itemId)
    const next = replica.project(itemId, lane?.entries ?? [], this.#getId)
    if (previous === next || (!edited && !replica.hasOverlay(itemId))) return null
    return {
      mode: 'optimistic',
      serviceName,
      itemId,
      type: next === undefined ? 'removed' : previous === undefined ? 'created' : 'patched',
      previousItem: previous ?? null,
      item: next ?? previous,
    }
  }

  /** Forget a lane once it is empty. */
  release(lane: MutationLane): void {
    const state = this.#require(lane)
    if (!state.running && !state.entries.length) this.#lanes.delete(state.key)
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
