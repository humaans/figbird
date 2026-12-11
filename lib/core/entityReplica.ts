import type {
  EntityKey,
  ItemId,
  OptimisticOverlayEntry,
  ProcessedCacheEvent,
  QueuedEvent,
  ServiceState,
} from './queryTypes.js'
import { entityKey } from './queryTypes.js'
import { sameValue } from './valueEquality.js'

/**
 * Dual-layer entity store for one service.
 *
 * Invariants:
 * - `#synced` is written ONLY by confirmed server data
 *   (realtime events, fetch responses, confirmed mutation acks, and unmasked
 *   DevTools local edits). Optimistic mutations never touch `#synced`.
 * - `#visible` (`service.entities`) always equals
 *   `rebase(#synced, #overlay)`.
 */
export class EntityReplica {
  readonly #synced = new Map<EntityKey, unknown>()
  readonly #overlay = new Map<EntityKey, OptimisticOverlayEntry>()
  readonly #visible: Map<EntityKey, unknown>
  /** Counts confirmations and invalidations, so each can be ordered against the others. */
  #tick = 0
  /** The tick at which the server last confirmed each row. */
  readonly #confirmedAt = new Map<EntityKey, number>()
  #invalidatedAt = 0
  /** Rows last confirmed by a response whose request predates the last invalidation. */
  readonly #sentBeforeGap = new Set<EntityKey>()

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
    return (this.#confirmedAt.get(key) ?? 0) > tick
  }

  /**
   * The service may have missed changes: a cached row says what the server holds
   * only once it is confirmed again.
   */
  invalidate(): void {
    this.#invalidatedAt = ++this.#tick
    this.#sentBeforeGap.clear()
  }

  /** Whether the row is cached and was confirmed since the service last may have missed changes. */
  isCurrent(key: EntityKey): boolean {
    return this.confirmedSince(key, this.#invalidatedAt) && !this.#sentBeforeGap.has(key)
  }

  /** Write a confirmed server row and refresh the visible view. */
  writeSynced(key: EntityKey, item: unknown): void {
    this.#confirm(key, item)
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

  /**
   * Apply queued server and optimistic events atomically to the dual-layer store.
   *
   * - Server events compare staleness against `#synced` (never against an optimistic
   *   projection) and write only to `#synced`, refreshing `#visible`.
   * - Optimistic events write only to `#overlay` (plus an optional confirmed
   *   `syncedUpdate` committed in the same batch on mutation settlement or lane
   *   rebase) and refresh `#visible`.
   */
  applyEvents({
    serviceName,
    events,
    getId,
    isItemStale,
    processedEvents,
  }: {
    serviceName: string
    events: readonly QueuedEvent[]
    getId: (item: unknown) => ItemId | undefined
    isItemStale: (curr: unknown, next: unknown) => boolean
    processedEvents: ProcessedCacheEvent[]
  }): void {
    for (const queued of events) {
      const id = getId(queued.item)
      if (id === undefined) continue
      const itemId = entityKey(id)

      // A copy nobody has confirmed since the service may have missed changes does
      // not say what the row was on the server before this event.
      const previousUnconfirmed = this.#synced.has(itemId) && !this.isCurrent(itemId)
      const unconfirmed = previousUnconfirmed ? { previousUnconfirmed: true as const } : {}

      if (queued.mode === 'optimistic') {
        const previousItem = this.#visible.get(itemId) ?? null
        const confirmedItem = queued.syncedUpdate ? undefined : this.#synced.get(itemId)
        if (queued.syncedUpdate) {
          if (queued.syncedUpdate.type === 'removed') this.#forget(itemId)
          else this.#confirm(itemId, queued.syncedUpdate.item)
        }
        if (queued.hasOptimistic) {
          this.setOverlay(
            itemId,
            queued.type === 'removed' ? { kind: 'delete' } : { kind: 'upsert', item: queued.item },
          )
        } else {
          this.setOverlay(itemId, null)
        }
        processedEvents.push({
          ...queued,
          serviceName,
          previousItem,
          itemId,
          ...unconfirmed,
          ...(confirmedItem === undefined ? {} : { confirmedItem }),
        })
        continue
      }

      const previousSynced = this.#synced.get(itemId) ?? null
      let event = queued
      if (previousSynced && event.type !== 'removed' && isItemStale(previousSynced, event.item)) {
        // An older created still tells queries the row exists; they get the newer
        // confirmed copy, since the row may have reached the cache without joining them.
        if (event.type !== 'created') continue
        event = { ...event, item: previousSynced, membershipOnly: true }
      }
      const sentAt = event.source === 'fetch' ? event.sentAt : undefined
      if (event.source === 'fetch' && sameValue(previousSynced, event.item)) {
        this.#confirm(itemId, previousSynced, sentAt)
        continue
      }

      const previousVisible = this.#visible.get(itemId) ?? null
      if (event.type === 'removed') {
        this.deleteSynced(itemId)
      } else {
        this.#confirm(itemId, event.item, sentAt)
        this.#syncVisible(itemId)
      }
      processedEvents.push({
        ...event,
        serviceName,
        previousItem: previousVisible,
        itemId,
        ...unconfirmed,
      })
    }
  }

  /** Store a confirmed row. `sentAt` is the stamp of the request that fetched it, if one did. */
  #confirm(key: EntityKey, item: unknown, sentAt?: number): void {
    // A response from before the gap never makes a row current, and never takes that
    // away from a row something newer has confirmed since.
    const sentBeforeGap = sentAt !== undefined && sentAt < this.#invalidatedAt
    if (sentBeforeGap && !this.isCurrent(key)) this.#sentBeforeGap.add(key)
    else if (!sentBeforeGap) this.#sentBeforeGap.delete(key)
    this.#synced.set(key, item)
    this.#confirmedAt.set(key, ++this.#tick)
  }

  #forget(key: EntityKey): void {
    this.#synced.delete(key)
    this.#confirmedAt.delete(key)
    this.#sentBeforeGap.delete(key)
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
