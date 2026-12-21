import type {
  EntityKey,
  ItemId,
  MutationDescriptor,
  ProcessedServerEvent,
  OptimisticOverlayEntry,
  ProcessedCacheEvent,
  QueuedEvent,
  RowSource,
  ServiceState,
} from './queryTypes.js'
import { entityKey } from './queryTypes.js'
import { datesToIso } from './wireDates.js'
import { sameValue } from './valueEquality.js'

interface OptimisticData {
  data: unknown
  /** An explicit optimistic item, which replaces the entity rather than patching it. */
  explicit: boolean
}

interface PendingWrite {
  optimistic: boolean
  desc: MutationDescriptor
}

/**
 * Dual-layer entity store for one service.
 *
 * Invariants:
 * - `#synced` is the base for per-ID writes. A bulk create can supply a
 *   temporary base for a subsequent edit. It has no confirmation and cannot
 *   establish freshness until a server answer replaces it.
 * - `#visible` (`service.entities`) always equals
 *   `rebase(#synced, #overlay)`.
 */
export class EntityReplica {
  readonly #wireForms = new WeakMap<MutationDescriptor, OptimisticData>()
  // Track the value itself. Journal replay can still reference a draft
  // after a complete reply has replaced it under the same ID.
  readonly #drafts = new WeakSet<object>()
  readonly #synced = new Map<EntityKey, unknown>()
  readonly #overlay = new Map<EntityKey, OptimisticOverlayEntry>()
  readonly #visible: Map<EntityKey, unknown>
  /** Counts confirmations and invalidations, so each can be ordered against the others. */
  #tick = 0
  readonly #confirmations = new Map<
    EntityKey,
    { at: number; source: RowSource; invalidatedAt: number | undefined }
  >()
  #invalidatedAt = 0

  constructor(visible: Map<EntityKey, unknown> = new Map()) {
    this.#visible = visible
  }

  get synced(): ReadonlyMap<EntityKey, unknown> {
    return this.#synced
  }

  get overlay(): ReadonlyMap<EntityKey, OptimisticOverlayEntry> {
    return this.#overlay
  }

  get visible(): Map<EntityKey, unknown> {
    return this.#visible
  }

  getSynced(key: EntityKey): unknown {
    return this.#synced.get(key)
  }

  hasSynced(key: EntityKey): boolean {
    return this.#synced.has(key)
  }

  hasOverlay(key: EntityKey): boolean {
    return this.#overlay.has(key)
  }

  getVisible(key: EntityKey): unknown {
    return this.#visible.get(key)
  }

  isDraft(item: unknown): boolean {
    return typeof item === 'object' && item !== null && this.#drafts.has(item)
  }

  /**
   * Stamp a request being sent. A row it returns is confirmed when the response lands,
   * which is what tells a later-landing response that the two overlapped. The stamp
   * says whether the request went out before the service last may have missed
   * changes, in which case its rows are confirmed but not current.
   */
  stamp(): number {
    return ++this.#tick
  }

  /** Whether the server confirmed the row after `tick`. */
  confirmedSince(key: EntityKey, tick: number): boolean {
    return (this.#confirmations.get(key)?.at ?? 0) > tick
  }

  /**
   * The service may have missed changes: a cached row says what the server holds
   * only once it is confirmed again.
   */
  invalidate(): void {
    this.#invalidatedAt = ++this.#tick
  }

  /** Keep a disputed row visible without letting it decide related queries. */
  invalidateRow(key: EntityKey): void {
    const confirmation = this.#confirmations.get(key)
    if (confirmation) confirmation.invalidatedAt = ++this.#tick
  }

  /** A request sent before this gap cannot make the cached row current. */
  pendingInvalidation(key: EntityKey): number {
    if (this.isCurrent(key)) return 0
    return Math.max(this.#invalidatedAt, this.#confirmations.get(key)?.invalidatedAt ?? 0)
  }

  /** Whether the row is cached and was confirmed since the service last may have missed changes. */
  isCurrent(key: EntityKey): boolean {
    return this.sourceOf(key) !== 'stale'
  }

  /** Where queries learned the current version, before applying the next change. */
  sourceOf(key: EntityKey): RowSource {
    const confirmation = this.#confirmations.get(key)
    if (!confirmation || confirmation.invalidatedAt || confirmation.at <= this.#invalidatedAt)
      return 'stale'
    return confirmation.source
  }

  /** Write a confirmed server row and refresh the visible view. */
  writeSynced(key: EntityKey, item: unknown): void {
    this.#confirm(key, item)
    this.#syncVisible(key)
  }

  /** A batch draft may support a dependent patch but has no server stamp. */
  stageBatchCreate(key: EntityKey, item: unknown): void {
    this.#synced.set(key, item)
    this.#syncVisible(key)
  }

  /** Remove a confirmed server row and refresh the visible view. */
  deleteSynced(key: EntityKey): void {
    this.#forget(key)
    this.#syncVisible(key)
  }

  /** Set or clear the optimistic overlay for `key` and refresh the visible view. */
  setOverlay(key: EntityKey, entry: OptimisticOverlayEntry | null): void {
    if (entry === null) this.#overlay.delete(key)
    else this.#overlay.set(key, entry)
    this.#syncVisible(key)
  }

  /** Apply an explicit DevTools local edit without breaking overlay separation. */
  editLocal(key: EntityKey, item: unknown): void {
    if (this.#overlay.has(key)) {
      this.#overlay.set(key, { kind: 'upsert', item })
    } else {
      this.#confirm(key, item)
    }
    this.#syncVisible(key)
  }

  /** Rebuild the visible row from one confirmed value and the lane's ordered intents. */
  project(
    key: EntityKey,
    writes: readonly PendingWrite[],
    getId: (item: unknown) => ItemId | undefined,
  ): unknown {
    let next = this.#synced.get(key)
    let pending = false
    for (const write of writes) {
      if (!write.optimistic) continue
      pending = true
      next = this.#applyIntent(next, write.desc, getId)
    }
    this.setOverlay(
      key,
      !pending ? null : next === undefined ? { kind: 'delete' } : { kind: 'upsert', item: next },
    )
    return next
  }

  /** Projections hold Dates in wire form, so they match like the rows the server sends. */
  #applyIntent(
    current: unknown,
    desc: MutationDescriptor,
    getId: (item: unknown) => ItemId | undefined,
  ): unknown {
    if (desc.method === 'remove') return undefined
    const { data, explicit } = this.optimisticData(desc)
    if (desc.method === 'create' || explicit) return data

    const currentRecord =
      current && typeof current === 'object' ? (current as Record<string, unknown>) : null
    const patch = data as Record<string, unknown>
    if (!currentRecord && getId(patch) === undefined) return current
    const next = { ...currentRecord, ...patch }
    if (!currentRecord || this.isDraft(currentRecord)) this.#drafts.add(next)
    return next
  }

  /**
   * The data a write projects — an explicit optimistic item, else its payload (or
   * `optimisticPatch`) — in the form server rows carry (Dates as ISO strings). A
   * write's data is re-projected on every lane transition; converting it once per
   * write keeps the projected item's identity stable across those passes. Keyed by
   * the descriptor (one per call), not the app's data object, which an app may reuse
   * and mutate between writes.
   */
  optimisticData(desc: Exclude<MutationDescriptor, { method: 'remove' }>): OptimisticData {
    let wire = this.#wireForms.get(desc)
    if (!wire) {
      const explicit = desc.optimistic != null && typeof desc.optimistic !== 'boolean'
      const value = explicit
        ? desc.optimistic
        : desc.method === 'create'
          ? desc.data
          : (desc.optimisticPatch ?? desc.data)
      let data = datesToIso(value)
      // A create input need not contain server defaults. Own the draft so
      // returning the input object as the server reply can still confirm it.
      if (desc.method === 'create' && !explicit) {
        const asDraft = (item: unknown) => {
          if (!item || typeof item !== 'object') return item
          const draft = { ...item }
          this.#drafts.add(draft)
          return draft
        }
        data = Array.isArray(data) ? data.map(asDraft) : asDraft(data)
      }
      wire = { data, explicit }
      this.#wireForms.set(desc, wire)
    }
    return wire
  }

  /** Rebase a pending write before the next change in the same batch observes this row. */
  applyEvents({
    serviceName,
    events,
    getId,
    isItemStale,
    isInvalidation,
    processedEvents,
    rebase,
  }: {
    serviceName: string
    events: readonly QueuedEvent[]
    getId: (item: unknown) => ItemId | undefined
    isItemStale: (curr: unknown, next: unknown) => boolean
    isInvalidation?: (event: QueuedEvent, id: EntityKey, current: unknown) => boolean
    processedEvents: ProcessedCacheEvent[]
    rebase?: (event: ProcessedServerEvent, previousVisible: unknown) => ProcessedServerEvent | null
  }): void {
    for (const queued of events) {
      const id = getId(queued.item)
      if (id === undefined) continue
      const itemId = entityKey(id)

      const previousSynced = this.#synced.get(itemId) ?? null
      if (isInvalidation?.(queued, itemId, previousSynced)) {
        this.invalidateRow(itemId)
        continue
      }
      let event = queued
      if (previousSynced && event.type !== 'removed' && isItemStale(previousSynced, event.item)) {
        // An older created still tells queries the row exists; they get the newer
        // confirmed copy, since the row may have reached the cache without joining them.
        if (event.type !== 'created') continue
        event = { ...event, item: previousSynced, membershipOnly: true }
      }
      const sentAt = event.source === 'fetch' ? event.sentAt : undefined
      if (
        !event.membershipOnly &&
        event.source === 'fetch' &&
        event.type !== 'removed' &&
        // Equal fields do not give a draft the authority of a fetched row.
        !this.isDraft(previousSynced) &&
        sameValue(previousSynced, event.item)
      ) {
        this.#confirm(itemId, previousSynced, sentAt)
        continue
      }

      const previousSource = this.sourceOf(itemId)
      const previousVisible = this.#visible.get(itemId) ?? null
      if (event.type === 'removed') {
        this.deleteSynced(itemId)
      } else if (!event.membershipOnly) {
        this.#confirm(itemId, event.item, sentAt)
        this.#syncVisible(itemId)
      }
      const confirmed: ProcessedServerEvent = {
        ...event,
        serviceName,
        previousItem: previousSynced,
        itemId,
        previousSource,
      }
      const change = rebase ? rebase(confirmed, previousVisible) : confirmed
      if (change) processedEvents.push(change)
    }
  }

  /** Store a confirmed row. `sentAt` is the stamp of the request that fetched it, if one did. */
  #confirm(key: EntityKey, item: unknown, sentAt?: number): void {
    const at = ++this.#tick
    let source: RowSource = 'live'
    let invalidatedAt: number | undefined
    if (sentAt !== undefined) {
      const prior = this.sourceOf(key)
      // A read sent before a row or service invalidation cannot repair it.
      const gap = this.pendingInvalidation(key)
      if (sentAt < gap) invalidatedAt = gap
      // Equal responses preserve when the current version first appeared.
      source = prior !== 'stale' && this.#synced.get(key) === item ? prior : { fetchTick: at }
    }
    this.#synced.set(key, item)
    this.#confirmations.set(key, { at, source, invalidatedAt })
  }

  #forget(key: EntityKey): void {
    this.#synced.delete(key)
    this.#confirmations.delete(key)
  }

  #syncVisible(key: EntityKey): void {
    const overlay = this.#overlay.get(key)
    if (overlay) {
      if (overlay.kind === 'delete') this.#visible.delete(key)
      else this.#visible.set(key, overlay.item)
      return
    }
    const synced = this.#synced.get(key)
    if (synced === undefined) this.#visible.delete(key)
    else this.#visible.set(key, synced)
  }
}

const replicas = new WeakMap<object, EntityReplica>()

/** Return the `EntityReplica` backing a `ServiceState` without exposing internal maps on snapshots. */
export function replicaOf<TMeta>(service: ServiceState<TMeta>): EntityReplica {
  let replica = replicas.get(service)
  if (!replica) {
    replica = new EntityReplica(service.entities)
    replicas.set(service, replica)
  }
  return replica
}
