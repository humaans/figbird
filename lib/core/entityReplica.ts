import type {
  EntityKey,
  ItemId,
  MutationDescriptor,
  ProcessedProjectionEvent,
  ProcessedServerEvent,
  OptimisticOverlayEntry,
  ProcessedCacheEvent,
  QueuedEvent,
  RowSource,
  ServiceState,
} from './queryTypes.js'
import { alreadySees, entityKey, isIdOnlyPayload } from './queryTypes.js'
import type { SeesTransaction } from '../adapters/adapter.js'
import { datesToIso } from './wireDates.js'
import { isPlainRecord, sameValue } from './valueEquality.js'

interface OptimisticData {
  data: unknown
  /** An explicit optimistic item, which replaces the entity rather than patching it. */
  explicit: boolean
}

interface PendingWrite {
  optimistic: boolean
  desc: MutationDescriptor
}

interface StampedRow {
  item: unknown
  at: number
}

interface Confirmation extends StampedRow {
  /** A fetch started before a write cannot be its echo. */
  requestedAt: number | undefined
  source: RowSource
  invalidatedAt: number | undefined
  sees: SeesTransaction | undefined
}

/** Independent evidence for an ID. Only confirmed values establish freshness.
 * Accepted changes are folded into one private value for existing readers.
 * Batch drafts have no keyed mutation lane, so keep their pending event here. */
interface RecordBase {
  confirmed?: Confirmation
  accepted?: StampedRow
  /** A selected reply may prove ordering even without an optimistic edit. */
  ordering?: unknown
  creation?: ProcessedProjectionEvent
}

const MAX_REMEMBERED_GONE = 1000

/** Project pending intents over the latest accepted or confirmed value. */
export class EntityReplica {
  readonly #wireForms = new WeakMap<MutationDescriptor, OptimisticData>()
  // Track the value itself. Journal replay can still reference a draft
  // after a complete reply has replaced it under the same ID.
  readonly #drafts = new WeakSet<object>()
  readonly #bases = new Map<EntityKey, RecordBase>()
  /** What the last event for a row we no longer hold had seen, so an older one can't bring it back. */
  readonly #gone = new Map<EntityKey, { sees: SeesTransaction }>()
  readonly #overlay = new Map<EntityKey, OptimisticOverlayEntry>()
  readonly #visible: Map<EntityKey, unknown>
  /** Counts confirmations and invalidations, so each can be ordered against the others. */
  #tick = 0
  #invalidatedAt = 0

  constructor(visible: Map<EntityKey, unknown> = new Map()) {
    this.#visible = visible
  }

  get bases(): ReadonlyMap<EntityKey, RecordBase> {
    return this.#bases
  }

  get overlay(): ReadonlyMap<EntityKey, OptimisticOverlayEntry> {
    return this.#overlay
  }

  get visible(): Map<EntityKey, unknown> {
    return this.#visible
  }

  getBase(key: EntityKey): unknown {
    const base = this.#bases.get(key)
    return base?.accepted?.item ?? base?.confirmed?.item ?? base?.creation?.item
  }

  /** Only a row the server has accepted can be removed by a later omission. */
  accepted(key: EntityKey) {
    const base = this.#bases.get(key)
    return base?.accepted ?? base?.confirmed
  }

  getSynced(key: EntityKey): unknown {
    return this.#bases.get(key)?.confirmed?.item
  }

  hasSynced(key: EntityKey): boolean {
    return this.#bases.get(key)?.confirmed !== undefined
  }

  /** An accepted input can restore a reader, never establish new membership. */
  hasPrivateBase(key: EntityKey, since = 0): boolean {
    return (this.#bases.get(key)?.accepted?.at ?? 0) > since
  }

  /** Keep one private comparison value across projections which select
   * different keys. No selected fields are used to build a visible row. */
  rememberReply(
    key: EntityKey,
    reply: unknown,
    isItemStale: (current: unknown, next: unknown) => boolean,
  ): void {
    if (
      reply == null ||
      isIdOnlyPayload(reply) ||
      this.predatesAcceptedWrite(key, reply, isItemStale)
    )
      return
    const base = this.#bases.get(key) ?? {}
    const previous = base.ordering
    base.ordering =
      isPlainRecord(previous) && isPlainRecord(reply) ? { ...previous, ...reply } : reply
    this.#bases.set(key, base)
  }

  predatesAcceptedWrite(
    key: EntityKey,
    item: unknown,
    isItemStale: (current: unknown, next: unknown) => boolean,
  ): boolean {
    const ordering = this.#bases.get(key)?.ordering
    return ordering !== undefined && isItemStale(ordering, item)
  }

  hasOverlay(key: EntityKey): boolean {
    return this.#overlay.has(key)
  }

  getProjected(key: EntityKey): unknown {
    const overlay = this.#overlay.get(key)
    if (overlay) return overlay.kind === 'delete' ? undefined : overlay.item
    return this.getBase(key)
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
    return (this.#bases.get(key)?.confirmed?.at ?? 0) > tick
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
    const confirmation = this.#bases.get(key)?.confirmed
    if (confirmation) confirmation.invalidatedAt = ++this.#tick
  }

  /** A request sent before this gap cannot make the cached row current. */
  pendingInvalidation(key: EntityKey): number {
    if (this.isCurrent(key)) return 0
    return Math.max(this.#invalidatedAt, this.#bases.get(key)?.confirmed?.invalidatedAt ?? 0)
  }

  /** Whether the row is cached and was confirmed since the service last may have missed changes. */
  isCurrent(key: EntityKey): boolean {
    return this.sourceOf(key) !== 'stale'
  }

  /** Where queries learned the current version, before applying the next change. */
  sourceOf(key: EntityKey): RowSource {
    const base = this.#bases.get(key)
    const confirmation = base?.confirmed
    if (
      !confirmation ||
      base.accepted ||
      confirmation.invalidatedAt ||
      confirmation.at <= this.#invalidatedAt
    )
      return 'stale'
    return confirmation.source
  }

  /** Write a confirmed server row and refresh the visible view. */
  writeSynced(key: EntityKey, item: unknown): void {
    this.#confirm(key, item)
    this.#syncVisible(key)
  }

  /** A pending bulk create supplies a base to edits on each ID. Only the
   * original draft can be retired. An intervening confirmation wins. */
  stageBatchCreate(creation: ProcessedProjectionEvent): boolean {
    const key = creation.itemId
    if (this.#bases.has(key)) return false
    this.#bases.set(key, { creation })
    this.#syncVisible(key)
    return true
  }

  settleBatchCreate(key: EntityKey, item: unknown, outcome: 'accepted' | 'rejected'): boolean {
    const base = this.#bases.get(key)
    if (!base?.creation || base.creation.item !== item) return false
    if (outcome === 'accepted') this.#acknowledge(key, item)
    else this.forget(key)
    return true
  }

  /** Apply only this intent. Later queued edits must remain reversible. */
  acknowledgeWrite(
    key: EntityKey,
    desc: MutationDescriptor,
    getId: (item: unknown) => ItemId | undefined,
    dispatched?: { base: unknown; sentAt: number } | null,
  ): void {
    if (desc.method === 'create' && this.hasSynced(key)) return
    const current = this.getBase(key)
    let next = this.#applyIntent(current, desc, getId)
    const confirmed = this.#bases.get(key)?.confirmed
    if (dispatched && confirmed && (confirmed.requestedAt ?? confirmed.at) > dispatched.sentAt) {
      // A newer row may contain a normalized echo or an unrelated edit.
      // Keep fields the server changed and accept the rest of our intent.
      // A first fetch can supply the fields missing at dispatch. There is
      // no earlier row to compare, so retain the edit already on screen.
      const baseline =
        dispatched.base ?? (confirmed.requestedAt !== undefined ? current : undefined)
      if (!isPlainRecord(baseline) || !isPlainRecord(current) || !isPlainRecord(next)) return
      const unchanged = Object.entries(next).filter(([field]) =>
        sameValue(baseline[field], current[field]),
      )
      next = { ...current, ...Object.fromEntries(unchanged) }
      if (sameValue(next, current)) return
    }
    this.#acknowledge(key, next)
  }

  #acknowledge(key: EntityKey, item: unknown): void {
    if (item == null) return
    const base = this.#bases.get(key) ?? {}
    delete base.creation
    base.accepted = { item, at: ++this.#tick }
    this.#bases.set(key, base)
    this.#syncVisible(key)
  }

  forget(key: EntityKey): void {
    if (this.sourceOf(key) === 'live')
      this.#rememberGone(key, this.#bases.get(key)?.confirmed?.sees)
    this.#bases.delete(key)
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

  /** Rebuild the projected row from one base and the lane's ordered intents. */
  project(
    key: EntityKey,
    writes: readonly PendingWrite[],
    getId: (item: unknown) => ItemId | undefined,
  ): unknown {
    let next = this.getBase(key)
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
    for (const received of events) {
      const id = getId(received.item)
      if (id === undefined) continue
      const itemId = entityKey(id)

      const previousSynced = this.getSynced(itemId) ?? null
      const superseded =
        alreadySees(this.#bases.get(itemId)?.confirmed, received) ||
        alreadySees(this.#gone.get(itemId), received)
      // Every query already heard about a newer change to this row.
      if (superseded && (previousSynced === null || this.sourceOf(itemId) === 'live')) continue
      // Only one query's read is known to be newer. The others may still need the row.
      const queued: QueuedEvent = superseded
        ? {
            ...received,
            type: received.type === 'created' ? 'created' : 'patched',
            item: previousSynced,
            membershipOnly: true,
          }
        : received
      if (isInvalidation?.(queued, itemId, previousSynced)) {
        this.invalidateRow(itemId)
        continue
      }
      if (queued.type !== 'removed' && this.predatesAcceptedWrite(itemId, queued.item, isItemStale))
        continue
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
        previousSynced !== null &&
        !this.hasPrivateBase(itemId) &&
        sameValue(previousSynced, event.item)
      ) {
        this.#confirm(itemId, previousSynced, sentAt, queued.sees)
        continue
      }

      const previousSource = this.sourceOf(itemId)
      const previousVisible = this.getProjected(itemId) ?? null
      if (event.type === 'removed') {
        this.forget(itemId)
        this.#rememberGone(itemId, event.sees)
      } else if (!event.membershipOnly) {
        this.#confirm(itemId, event.item, sentAt, event.sees)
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

  #rememberGone(key: EntityKey, sees: SeesTransaction | undefined): void {
    if (!sees) return
    this.#gone.delete(key)
    this.#gone.set(key, { sees })
    if (this.#gone.size > MAX_REMEMBERED_GONE) this.#gone.delete(this.#gone.keys().next().value!)
  }

  /** Store a confirmed row. `sentAt` is the stamp of the request that fetched it, if one did. */
  #confirm(key: EntityKey, item: unknown, sentAt?: number, sees?: SeesTransaction): void {
    const at = ++this.#tick
    let source: RowSource = 'live'
    let invalidatedAt: number | undefined
    if (sentAt !== undefined) {
      const prior = this.sourceOf(key)
      // A read sent before a row or service invalidation cannot repair it.
      const gap = this.pendingInvalidation(key)
      if (sentAt < gap) invalidatedAt = gap
      // Equal responses preserve when the current version first appeared.
      source = prior !== 'stale' && this.getSynced(key) === item ? prior : { fetchTick: at }
    }
    this.#bases.set(key, {
      confirmed: { item, at, requestedAt: sentAt, source, invalidatedAt, sees },
    })
  }

  #syncVisible(key: EntityKey): void {
    const projected = this.getProjected(key)
    if (projected === undefined || this.hasPrivateBase(key)) this.#visible.delete(key)
    else this.#visible.set(key, projected)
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
