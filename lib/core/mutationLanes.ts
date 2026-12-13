import {
  entityKey,
  type EventType,
  type ItemId,
  type MutationDescriptor,
  type ProcessedProjectionEvent,
  type ProcessedServerEvent,
  type TraceCause,
} from './queryTypes.js'
import { datesToIso } from './wireDates.js'

export const ABSENT = Symbol('figbird.absent')
export type ProjectedEntity = unknown | typeof ABSENT

interface OptimisticData {
  data: unknown
  /** An explicit optimistic item, which replaces the entity rather than patching it. */
  explicit: boolean
}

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
  base: ProjectedEntity
  visible: ProjectedEntity
  lastPresent: unknown | null
  entries: TEntry[]
  running: boolean
  /** True once the head entry's transport has actually started (not merely waiting on peer transaction lanes). */
  inFlight: boolean
  /** The running entry during which realtime reported the row removed. */
  removedDuring: TEntry | undefined
  deferredQueryIds: Set<string>
  deferredProjection: ProcessedProjectionEvent | null
}

export interface ProjectionChange {
  lane: MutationLane
  previous: ProjectedEntity
  next: ProjectedEntity
  /** Whether the lane still holds optimistic entries masking confirmed state. */
  hasOptimistic: boolean
  membershipOnly?: true
}

export interface AuthoritativeTransition {
  projection: ProjectionChange
  event: ProcessedServerEvent
}

export type MutationOutcome = { ok: true; item: unknown } | { ok: false; error: Error }

export interface LaneSettlement<TEntry extends MutationLaneEntry> {
  projection: ProjectionChange
  cancelled: TEntry[]
  authoritativeEvent: ProcessedServerEvent | null
  /** True when the settling entry already projected a visible cache transition on enqueue. */
  alreadyProjected: boolean
}

export interface ReleasedLaneEffects {
  projection: ProcessedProjectionEvent | null
  queryIds: ReadonlySet<string>
}

/** Owns each entity's confirmed base and every transition of its mutation queue. */
export class MutationLanes<TEntry extends MutationLaneEntry> {
  readonly #lanes = new Map<string, MutationLaneState<TEntry>>()
  readonly #getId: (item: unknown) => ItemId | undefined
  readonly #isItemStale: (current: unknown, next: unknown) => boolean
  readonly #wireForms = new WeakMap<MutationDescriptor, OptimisticData>()
  readonly #projectedEntries = new WeakSet<TEntry>()

  constructor(
    getId: (item: unknown) => ItemId | undefined,
    isItemStale: (current: unknown, next: unknown) => boolean,
  ) {
    this.#getId = getId
    this.#isItemStale = isItemStale
  }

  get(serviceName: string, id: ItemId): MutationLane | undefined {
    return this.#lanes.get(this.#key(serviceName, id))
  }

  hasOptimisticCreate(serviceName: string, id: ItemId): boolean {
    return (
      this.#lanes
        .get(this.#key(serviceName, id))
        ?.entries.some(entry => entry.optimistic && entry.desc.method === 'create') ?? false
    )
  }

  /** The lane's last queued or in-flight create. */
  pendingCreate(lane: MutationLane): TEntry | undefined {
    return [...this.#require(lane).entries].reverse().find(entry => entry.desc.method === 'create')
  }

  ensure(serviceName: string, id: ItemId, cached: unknown): MutationLane {
    const key = this.#key(serviceName, id)
    let lane = this.#lanes.get(key)
    if (lane) return lane

    const base = cached ?? ABSENT
    lane = {
      key,
      serviceName,
      id,
      base,
      visible: base,
      lastPresent: cached ?? null,
      entries: [],
      running: false,
      inFlight: false,
      deferredQueryIds: new Set(),
      deferredProjection: null,
      removedDuring: undefined,
    }
    this.#lanes.set(key, lane)
    return lane
  }

  enqueue(lane: MutationLane, entry: TEntry): ProjectionChange {
    const state = this.#require(lane)
    state.entries.push(entry)
    const change = this.#reproject(state)
    if (entry.optimistic && change.previous !== change.next) {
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
  ): ProjectionChange | null {
    const state = this.#require(lane)
    if (state.entries.at(-1) !== entry) return null
    entry.desc = desc
    const change = this.#reproject(state)
    if (entry.optimistic && change.previous !== change.next) {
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
      state.inFlight = true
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

    state.entries.splice(index, 1)
    if (index === 0) {
      state.running = false
      state.inFlight = false
    }

    let cancelled: TEntry[] = []
    if (!outcome.ok && entry.desc.method === 'create') {
      cancelled = state.entries.splice(index)
    } else if (!outcome.ok && entry.desc.method === 'remove') {
      const nextCreate = state.entries.findIndex(
        (queued, queuedIndex) => queuedIndex >= index && queued.desc.method === 'create',
      )
      if (nextCreate !== -1) cancelled = state.entries.splice(nextCreate)
    } else if (outcome.ok && entry.desc.method === 'remove') {
      const nextCreate = state.entries.findIndex(
        (queued, queuedIndex) => queuedIndex >= index && queued.desc.method === 'create',
      )
      const end = nextCreate === -1 ? state.entries.length : nextCreate
      cancelled = state.entries.splice(index, end - index)
    }
    let authoritativeEvent: ProcessedServerEvent | null = null

    const removedDuring = state.removedDuring === entry
    if (removedDuring) state.removedDuring = undefined
    // Realtime can overtake the response: a newer patch or a later removal of the
    // row is already the base, and the older acknowledgement must not replace it.
    const superseded =
      outcome.ok &&
      entry.desc.method !== 'remove' &&
      (removedDuring || this.#isStale(state, outcome.item))

    if (outcome.ok && !superseded) {
      const type = MUTATION_EVENT_TYPE[entry.desc.method]
      const previousItem = state.base === ABSENT ? null : state.base
      const eventItem =
        entry.desc.method === 'remove' ? (outcome.item ?? state.lastPresent) : outcome.item
      this.#setBase(state, type, outcome.item)
      if (eventItem !== null && eventItem !== undefined) {
        authoritativeEvent = {
          mode: 'server',
          source: 'mutation',
          serviceName: state.serviceName,
          type,
          item: eventItem,
          previousItem,
          itemId: entityKey(state.id),
          ...(entry.cause === undefined ? {} : { cause: entry.cause }),
        }
      }
    }

    return {
      projection: this.#reproject(state),
      cancelled,
      authoritativeEvent,
      alreadyProjected: this.#projectedEntries.has(entry),
    }
  }

  acceptAuthoritative(
    lane: MutationLane,
    type: EventType,
    item: unknown,
  ): AuthoritativeTransition | null {
    const state = this.#require(lane)
    const previousItem = state.base === ABSENT ? null : state.base
    const stale = type !== 'removed' && this.#isStale(state, item)
    if (stale && type !== 'created') return null

    // A removal that takes the row away while a write is in flight happened after
    // that write succeeded, so its acknowledgement is older than everything from
    // here on — including a re-create — and must not replace it. The mark holds
    // until that write settles. A removal of an already-absent row (the echo of our
    // own earlier remove, ahead of a re-create) says nothing about the running write.
    if (type === 'removed' && state.inFlight && state.base !== ABSENT) {
      state.removedDuring = state.entries[0]
    }
    if (!stale) this.#setBase(state, type, item)
    // A stale create still establishes membership. Use the projected row for
    // live queries and the confirmed row for replaying the authoritative event.
    return {
      projection: stale
        ? {
            lane,
            previous: state.visible,
            next: state.visible,
            hasOptimistic: this.#hasOptimistic(state),
            membershipOnly: true,
          }
        : this.#reproject(state),
      event: {
        mode: 'server',
        source: 'realtime',
        serviceName: state.serviceName,
        type,
        item: stale ? previousItem : item,
        previousItem,
        itemId: entityKey(state.id),
        ...(stale ? { membershipOnly: true } : {}),
      },
    }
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
      const previousItem = lane.base === ABSENT ? null : lane.base
      const cause = [...lane.entries].reverse().find(entry => entry.optimistic)?.cause
      if (lane.visible === ABSENT) {
        if (!lane.lastPresent) continue
        events.push({
          mode: 'optimistic',
          serviceName,
          type: 'removed',
          item: lane.lastPresent,
          previousItem,
          itemId: entityKey(lane.id),
          mutationLaneKey: lane.key,
          ...(cause === undefined ? {} : { cause }),
        })
      } else {
        events.push({
          mode: 'optimistic',
          serviceName,
          type: lane.base === ABSENT ? 'created' : 'patched',
          item: lane.visible,
          previousItem,
          itemId: entityKey(lane.id),
          mutationLaneKey: lane.key,
          ...(cause === undefined ? {} : { cause }),
        })
      }
    }
    return events
  }

  #isStale(state: MutationLaneState<TEntry>, item: unknown): boolean {
    return state.base !== ABSENT && state.base !== null && this.#isItemStale(state.base, item)
  }

  #setBase(state: MutationLaneState<TEntry>, type: EventType, item: unknown): void {
    state.base = type === 'removed' ? ABSENT : item
    if (type !== 'removed') state.lastPresent = item
  }

  #hasOptimistic(state: MutationLaneState<TEntry>): boolean {
    return state.entries.some(entry => entry.optimistic)
  }

  #reproject(state: MutationLaneState<TEntry>): ProjectionChange {
    const previous = state.visible
    let next = state.base
    let hasOptimistic = false
    for (const entry of state.entries) {
      if (entry.optimistic) {
        hasOptimistic = true
        next = this.#applyIntent(next, entry.desc)
      }
    }
    state.visible = next
    if (next !== ABSENT) state.lastPresent = next
    return { lane: state, previous, next, hasOptimistic }
  }

  /** Projections hold Dates in wire form, so they match like the rows the server sends. */
  #applyIntent(current: ProjectedEntity, desc: MutationDescriptor): ProjectedEntity {
    if (desc.method === 'remove') return ABSENT
    const { data, explicit } = this.#optimisticData(desc)
    if (desc.method === 'create' || explicit) return data

    const currentRecord =
      current !== ABSENT && current && typeof current === 'object'
        ? (current as Record<string, unknown>)
        : null
    const patch = data as Record<string, unknown>
    if (!currentRecord && this.#getId(patch) === undefined) return current
    return { ...(currentRecord ?? {}), ...patch }
  }

  /**
   * The data a write projects — an explicit optimistic item, else its payload (or
   * `optimisticPatch`) — in the form server rows carry (Dates as ISO strings). A
   * write's data is re-projected on every lane transition; converting it once per
   * write keeps the projected item's identity stable across those passes. Keyed by
   * the descriptor (one per call), not the app's data object, which an app may reuse
   * and mutate between writes.
   */
  #optimisticData(desc: Exclude<MutationDescriptor, { method: 'remove' }>): OptimisticData {
    let wire = this.#wireForms.get(desc)
    if (!wire) {
      const explicit = desc.optimistic != null && typeof desc.optimistic !== 'boolean'
      const value = explicit
        ? desc.optimistic
        : desc.method === 'create'
          ? desc.data
          : (desc.optimisticPatch ?? desc.data)
      wire = { data: datesToIso(value), explicit }
      this.#wireForms.set(desc, wire)
    }
    return wire
  }

  #require(lane: MutationLane): MutationLaneState<TEntry> {
    const state = this.#lanes.get(lane.key)
    if (state !== lane) throw new Error(`figbird: inactive mutation lane ${lane.key}`)
    return state
  }

  #key(serviceName: string, id: ItemId): string {
    return JSON.stringify([serviceName, entityKey(id)])
  }
}

export const MUTATION_EVENT_TYPE = {
  create: 'created',
  update: 'updated',
  patch: 'patched',
  remove: 'removed',
} as const satisfies Record<MutationDescriptor['method'], EventType>
