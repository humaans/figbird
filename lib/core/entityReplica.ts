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
 * - I1 (Server-Only Synced): `#synced` is written ONLY by confirmed server data
 *   (realtime events, fetch responses, confirmed mutation acks, and unmasked
 *   DevTools local edits). Optimistic mutations never touch `#synced`.
 * - I3 (Rebased Visible View): `#visible` (`service.entities`) always equals
 *   `rebase(#synced, #overlay)`.
 */
export class EntityReplica {
  readonly #synced = new Map<EntityKey, unknown>()
  readonly #overlay = new Map<EntityKey, OptimisticOverlayEntry>()
  readonly #visible: Map<EntityKey, unknown>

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

  /** Write a confirmed server row and refresh the visible view. */
  writeSynced(key: EntityKey, item: unknown): void {
    this.#synced.set(key, item)
    this.#syncVisible(key)
  }

  /** Remove a confirmed server row and refresh the visible view. */
  deleteSynced(key: EntityKey): void {
    this.#synced.delete(key)
    this.#syncVisible(key)
  }

  /** Set or clear the optimistic overlay for `key` and refresh the visible view. */
  setOverlay(key: EntityKey, entry: OptimisticOverlayEntry | null): void {
    if (entry === null) this.#overlay.delete(key)
    else this.#overlay.set(key, entry)
    this.#syncVisible(key)
  }

  /** Delete an unreferenced entity from confirmed storage without clobbering any active overlay. */
  deleteUnreferenced(key: EntityKey): void {
    this.#synced.delete(key)
    this.#syncVisible(key)
  }

  /** Apply an explicit DevTools local edit without breaking overlay separation. */
  editLocal(key: EntityKey, item: unknown): void {
    if (this.#overlay.has(key)) {
      this.#overlay.set(key, { kind: 'upsert', item })
    } else {
      this.#synced.set(key, item)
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

      if (queued.mode === 'optimistic') {
        const previousItem = this.#visible.get(itemId) ?? null
        if (queued.syncedUpdate) {
          if (queued.syncedUpdate.type === 'removed') this.#synced.delete(itemId)
          else this.#synced.set(itemId, queued.syncedUpdate.item)
        }
        if (queued.hasOptimistic) {
          this.setOverlay(
            itemId,
            queued.type === 'removed' ? { kind: 'delete' } : { kind: 'upsert', item: queued.item },
          )
        } else {
          this.setOverlay(itemId, null)
        }
        processedEvents.push({ ...queued, serviceName, previousItem, itemId })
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
      if (event.source === 'fetch' && sameValue(previousSynced, event.item)) continue

      const previousVisible = this.#visible.get(itemId) ?? null
      if (event.type === 'removed') this.deleteSynced(itemId)
      else this.writeSynced(itemId, event.item)
      processedEvents.push({ ...event, serviceName, previousItem: previousVisible, itemId })
    }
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
