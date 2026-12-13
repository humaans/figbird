import { hashObject } from './hash.js'
import { isItemRemovedError } from './errors.js'
import { queryPolicy } from './queryMaintenance.js'
import {
  entityKey,
  queryOfParams,
  type EntityKey,
  type FindQueryConfig,
  type GetQueryConfig,
  type ItemId,
  type MatchResult,
  type ProcessedCacheEvent,
  type Query,
  type ServiceState,
} from './queryTypes.js'
import { sameValue } from './valueEquality.js'
import {
  isCompleteSetQuery,
  isLocallyMaintainedAllQuery,
  isUnprovenJoin,
} from './windowMaintenance.js'

/** Minimal query shape needed for coverage classification and containment checks. */
export type CoverageQuery<TMeta extends Record<string, unknown> = Record<string, unknown>> = Pick<
  Query<unknown, TMeta, unknown>,
  'queryId' | 'desc' | 'config' | 'maintenance' | 'serverDecided'
>

export interface NormalizedSliceParams {
  readonly rest: Record<string, unknown>
  readonly filter: Record<string, unknown> | undefined
}

/**
 * One canonical complete filter slice on a service.
 *
 * Keyed by canonical filter predicate (stripping `$sort` and normalizing pure
 * non-null `$in` sets), NOT by `queryId`, so queries never vouch for one another.
 *
 * A list and its slice relate in one of two ways. While the slice is trusted, the
 * list is a view of it: every event updates the slice and the list is recomputed
 * from it, as is any narrower read it covers. While the slice owes a refetch, the
 * list keeps its last rows current from events on its own until the response
 * replaces both. `QueryStore.checkCoverage` checks the first, and the fuzz tests
 * call it at every step.
 *
 *
 * - `syncedAt` is set only by a server commit
 *   of this slice or by a strictly broader trusted slice. Because narrowing over
 *   distinct canonical slice keys is a strict partial order, circular vouching is
 *   structurally impossible.
 */
export interface CoverageSlice {
  readonly key: string
  readonly isRoot: boolean
  readonly params: NormalizedSliceParams
  readonly matches: (item: unknown) => MatchResult
  /** Service `seq` as of which this slice is known complete. */
  syncedAt: number | undefined
  /** Wall-clock ms of the last server confirmation of this slice. */
  fetchedAt: number | undefined
  /** Service `seq` at which this slice was last invalidated. */
  requiredAt: number
  /** Visible entity keys currently belonging to this slice. */
  rowIds: Set<EntityKey>
  /** Locally-maintained `.all()` queries whose canonical filter equals this slice. */
  readonly owners: Set<string>
  /** Active server fetch attempts for owners of this slice (`queryId -> startedAt`). */
  readonly inFlight: Map<string, number>
}

export interface DroppedSliceCommit {
  readonly slice: CoverageSlice
  readonly droppedIds: readonly EntityKey[]
  readonly previousSyncedAt: number | undefined
  readonly trustedFrom: number
}

interface ServiceCoverage {
  seq: number
  trustedFrom: number
  readonly slices: Map<string, CoverageSlice>
  readonly querySliceKey: Map<string, string>
  readonly querySyncedAt: Map<string, number>
  readonly queryRequiredAt: Map<string, number>
  readonly waiters: Map<string, Set<string>>
}

const narrowsCache = new WeakMap<object, Map<string, boolean>>()

function normalizeParams(desc: CoverageQuery['desc']): NormalizedSliceParams {
  const raw = desc.params
  if (raw === null || typeof raw !== 'object') return { rest: {}, filter: undefined }
  const rest: Record<string, unknown> = { ...(raw as Record<string, unknown>) }
  delete rest.query
  const filter = queryOfParams(raw)
  return { rest, filter }
}

/** The values a condition admits when it is a plain scalar or a bare non-null `$in` list. */
function allowedValues(condition: unknown): readonly unknown[] | undefined {
  // SQL's `IN (NULL, ...)` never matches a null, while `= NULL` becomes `IS NULL`:
  // a null is only ever equal to itself, never a subset.
  if (condition === null) return undefined
  if (typeof condition !== 'object') return [condition]
  const keys = Object.keys(condition)
  const values = (condition as { $in?: unknown }).$in
  return keys.length === 1 && keys[0] === '$in' && Array.isArray(values) && !values.includes(null)
    ? values
    : undefined
}

/** Whether a field condition admits only values `other` admits (`v` means `{ $in: [v] }`). */
function implies(condition: unknown, other: unknown): boolean {
  if (sameValue(condition, other)) return true
  const values = allowedValues(condition)
  const otherValues = allowedValues(other)
  return (
    values !== undefined &&
    otherValues !== undefined &&
    values.every(value => otherValues.some(otherValue => sameValue(value, otherValue)))
  )
}

/**
 * Canonical identity for a slice's filter: strips `$sort` and normalizes pure
 * non-null `$in` sets so mutually-narrowing predicates (e.g. `status: 'a'`,
 * `status: { $in: ['a'] }`, and different `$in` element orders) share one slice.
 */
export function canonicalSliceKey(params: NormalizedSliceParams): string {
  const canonicalFilter: Record<string, unknown> = {}
  if (params.filter) {
    for (const [key, value] of Object.entries(params.filter)) {
      if (key === '$sort') continue
      if (key.startsWith('$')) {
        canonicalFilter[key] = value
        continue
      }
      const values = allowedValues(value)
      if (values !== undefined) {
        const unique = new Map<string, unknown>()
        for (const entry of values) unique.set(hashObject(entry), entry)
        const sorted = [...unique.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([, entry]) => entry)
        canonicalFilter[key] = { $canonicalIn: sorted }
      } else {
        canonicalFilter[key] = value
      }
    }
  }
  return hashObject({ rest: params.rest, filter: canonicalFilter })
}

/** Whether every row `query` can match is a row `slice` matches. */
export function queryNarrowsSlice<TMeta extends Record<string, unknown>>(
  query: CoverageQuery<TMeta>,
  slice: CoverageSlice,
): boolean {
  if (slice.isRoot) return true
  let known = narrowsCache.get(query.desc)
  if (!known) narrowsCache.set(query.desc, (known = new Map()))
  let result = known.get(slice.key)
  if (result === undefined) {
    result = filterNarrowsParams(normalizeParams(query.desc), slice.params)
    known.set(slice.key, result)
  }
  return result
}

function filterNarrowsParams(query: NormalizedSliceParams, source: NormalizedSliceParams): boolean {
  if (!sameValue(query.rest, source.rest)) return false
  return Object.entries(source.filter ?? {}).every(([key, value]) => {
    if (key === '$sort') return true
    if (query.filter === undefined || !Object.hasOwn(query.filter, key)) return false
    // Only a field condition's values are known to Figbird; an operator such as
    // `$or` or an app's custom one must match exactly.
    return key.startsWith('$')
      ? sameValue(query.filter[key], value)
      : implies(query.filter[key], value)
  })
}

/**
 * Service-scoped completeness ledger.
 *
 * Owns every completeness proof ("predicate P is complete as of seq V"),
 * invalidation clocks, slice in-flight tracking, and waiter wakeup queues so UI
 * queries stay pure projections and never vouch for one another.
 */
export class CoverageLedger {
  readonly #services = new Map<string, ServiceCoverage>()

  clear(): void {
    this.#services.clear()
  }

  deleteService(serviceName: string): void {
    this.#services.delete(serviceName)
  }

  seq(serviceName: string): number {
    return this.#services.get(serviceName)?.seq ?? 0
  }

  /** Register a locally-maintained `.all()` query as an owner of its canonical slice. */
  registerQuery<TMeta extends Record<string, unknown>>(
    query: Query<unknown, TMeta, unknown>,
  ): CoverageSlice | null {
    if (query.config.skip || !isLocallyMaintainedAllQuery(query)) return null
    const service = this.#ensure(query.desc.serviceName)
    const existingKey = service.querySliceKey.get(query.queryId)
    if (existingKey) {
      const existing = service.slices.get(existingKey)
      if (existing) return existing
    }
    const params = normalizeParams(query.desc)
    const key = canonicalSliceKey(params)
    let slice = service.slices.get(key)
    if (!slice) {
      slice = {
        key,
        isRoot: isCompleteSetQuery(query),
        params,
        matches: query.maintenance.matchesLocal,
        syncedAt: undefined,
        fetchedAt: undefined,
        requiredAt: 0,
        rowIds: new Set(),
        owners: new Set(),
        inFlight: new Map(),
      }
      service.slices.set(key, slice)
    }
    slice.owners.add(query.queryId)
    service.querySliceKey.set(query.queryId, key)
    return slice
  }

  /** Remove a vacuumed query from its slice and return any waiters whose slice disappeared. */
  unregisterQuery(serviceName: string, queryId: string): string[] {
    const service = this.#services.get(serviceName)
    if (!service) return []
    service.querySyncedAt.delete(queryId)
    service.queryRequiredAt.delete(queryId)
    for (const waiters of service.waiters.values()) waiters.delete(queryId)
    return this.leaveSlice(serviceName, queryId)
  }

  /** The slice a query owns, if any. */
  sliceOf(serviceName: string, queryId: string): CoverageSlice | undefined {
    const service = this.#services.get(serviceName)
    const sliceKey = service?.querySliceKey.get(queryId)
    return sliceKey === undefined ? undefined : service?.slices.get(sliceKey)
  }

  /**
   * Stop a query owning its slice, because it is gone or because only the server can
   * say what it holds. Returns the reads that were waiting on the slice for it.
   */
  leaveSlice(serviceName: string, queryId: string): string[] {
    const service = this.#services.get(serviceName)
    if (!service) return []
    const sliceKey = service.querySliceKey.get(queryId)
    if (!sliceKey) return []
    service.querySliceKey.delete(queryId)
    const slice = service.slices.get(sliceKey)
    if (!slice) return []
    slice.owners.delete(queryId)
    slice.inFlight.delete(queryId)
    if (slice.owners.size === 0) {
      service.slices.delete(sliceKey)
      return this.#takeWaiters(service, sliceKey)
    }
    if (slice.inFlight.size === 0) {
      return this.#takeWaiters(service, sliceKey)
    }
    return []
  }

  /** Count a moment the whole service may have missed changes (reconnect or `refetch(service)`). */
  invalidateService(serviceName: string): number {
    const service = this.#ensure(serviceName)
    service.seq += 1
    service.trustedFrom = service.seq
    return service.seq
  }

  /** Count a moment one query's rows (and its slice, if it owns one) may be stale. */
  requireQuery(serviceName: string, queryId: string): number {
    const service = this.#ensure(serviceName)
    service.seq += 1
    service.queryRequiredAt.set(queryId, service.seq)
    const sliceKey = service.querySliceKey.get(queryId)
    if (sliceKey) {
      const slice = service.slices.get(sliceKey)
      if (slice) slice.requiredAt = service.seq
    }
    return service.seq
  }

  /** Record that a server fetch attempt has started for `queryId` at `startedAt`. */
  beginInFlight(serviceName: string, queryId: string, startedAt: number): void {
    const service = this.#services.get(serviceName)
    const sliceKey = service?.querySliceKey.get(queryId)
    const slice = sliceKey ? service?.slices.get(sliceKey) : undefined
    if (slice) slice.inFlight.set(queryId, startedAt)
  }

  /** Record that `queryId`'s active server fetch attempt ended (settled, failed, or discarded). */
  endInFlight(serviceName: string, queryId: string): string[] {
    const service = this.#services.get(serviceName)
    const sliceKey = service?.querySliceKey.get(queryId)
    const slice = sliceKey ? service?.slices.get(sliceKey) : undefined
    if (!service || !slice) return []
    slice.inFlight.delete(queryId)
    return slice.inFlight.size === 0 ? this.#takeWaiters(service, slice.key) : []
  }

  /** Mark a slice untrusted after its owner's fetch failed and release any waiters. */
  markFailed(serviceName: string, queryId: string): string[] {
    const service = this.#services.get(serviceName)
    if (!service) return []
    const sliceKey = service.querySliceKey.get(queryId)
    const slice = sliceKey ? service.slices.get(sliceKey) : undefined
    if (!slice) return []
    slice.inFlight.delete(queryId)
    service.seq += 1
    slice.requiredAt = service.seq
    return slice.inFlight.size === 0 ? this.#takeWaiters(service, slice.key) : []
  }

  /** Whether a server response started at `attemptSyncedAt` is older than what `queryId` already holds. */
  isResponseSuperseded(
    serviceName: string,
    queryId: string,
    attemptSyncedAt: number | undefined,
  ): boolean {
    if (attemptSyncedAt === undefined) return false
    const current = this.#services.get(serviceName)?.querySyncedAt.get(queryId)
    return current !== undefined && attemptSyncedAt < current
  }

  /** Whether a settled query's rows are current as of every invalidation affecting it. */
  isQuerySynced(serviceName: string, queryId: string): boolean {
    const service = this.#services.get(serviceName)
    if (!service) return false
    const syncedAt = service.querySyncedAt.get(queryId)
    if (syncedAt === undefined) return false
    const sliceKey = service.querySliceKey.get(queryId)
    const slice = sliceKey ? service.slices.get(sliceKey) : undefined
    if (slice && !this.isSliceTrusted(serviceName, slice)) return false
    const required = Math.max(service.trustedFrom, service.queryRequiredAt.get(queryId) ?? 0)
    return syncedAt >= required
  }

  /** The one test of whether a slice may vouch for reads on its service. */
  isSliceTrusted(serviceName: string, slice: CoverageSlice): boolean {
    const service = this.#services.get(serviceName)
    if (!service || slice.syncedAt === undefined || slice.owners.size === 0) return false
    return slice.syncedAt >= Math.max(service.trustedFrom, slice.requiredAt)
  }

  /** Whether a query (or its slice) already has a request out started since `minSeq`. */
  hasInFlightSince(
    serviceName: string,
    queryId: string,
    minSeq: number,
    inFlightSyncedAt: (queryId: string) => number | undefined,
  ): boolean {
    const direct = inFlightSyncedAt(queryId)
    if (direct !== undefined && direct >= minSeq) return true
    const service = this.#services.get(serviceName)
    const sliceKey = service?.querySliceKey.get(queryId)
    const slice = sliceKey ? service?.slices.get(sliceKey) : undefined
    if (!slice) return false
    for (const ownerId of slice.owners) {
      const sentAt = inFlightSyncedAt(ownerId)
      if (sentAt !== undefined && sentAt >= minSeq) return true
    }
    return false
  }

  /**
   * Commit a server response for `query`. If `query` owns a slice, updates that
   * slice's authoritative membership and freshness and returns any dropped row IDs.
   */
  commitServerQuery<TMeta extends Record<string, unknown>>(
    query: Query<unknown, TMeta, unknown>,
    previousQueryIds: readonly EntityKey[],
    syncedAt: number | undefined,
    fetchedAt: number,
  ): DroppedSliceCommit | null {
    const serviceName = query.desc.serviceName
    const service = this.#ensure(serviceName)
    if (syncedAt !== undefined) {
      service.querySyncedAt.set(query.queryId, syncedAt)
      const required = service.queryRequiredAt.get(query.queryId)
      if (required !== undefined && syncedAt >= required) {
        service.queryRequiredAt.delete(query.queryId)
      }
    }

    const slice = this.registerQuery(query)
    if (!slice) return null
    slice.inFlight.delete(query.queryId)
    const previousSyncedAt = slice.syncedAt
    // A response sent before the slice's last sync is older than what another owner
    // already committed: it must not replace the shared membership.
    if (syncedAt !== undefined && previousSyncedAt !== undefined && syncedAt < previousSyncedAt) {
      return null
    }
    const nextIds = new Set(query.rows.ids)
    const droppedSet = new Set<EntityKey>()
    for (const id of slice.rowIds) {
      if (!nextIds.has(id)) droppedSet.add(id)
    }
    for (const id of previousQueryIds) {
      if (!nextIds.has(id)) droppedSet.add(id)
    }
    slice.rowIds = nextIds
    slice.fetchedAt = fetchedAt
    if (syncedAt !== undefined) {
      slice.syncedAt = Math.max(slice.syncedAt ?? -Infinity, syncedAt)
    }
    return {
      slice,
      droppedIds: [...droppedSet],
      previousSyncedAt,
      trustedFrom: service.trustedFrom,
    }
  }

  /**
   * Record that `query` was answered locally from a trusted slice.
   *
   * - Marks `query` current as of the service's current `seq` (so an older server
   *   request still in flight cannot overwrite it).
   * - If `query` is a strictly narrower `.all()` slice (distinct `sliceKey` from
   *   `sourceSliceKey`), promotes its own slice as complete as of `sourceSyncedAt`
   *   so narrower reads stay covered even if the broader slice is later GC'd.
   *   Because narrowing across distinct canonical slice keys is a strict partial
   *   order, the child slice can never vouch back for its source.
   */
  commitLocalQuery<TMeta extends Record<string, unknown>>(
    query: Query<unknown, TMeta, unknown>,
    sourceSliceKey: string | undefined,
    sourceSyncedAt: number | undefined,
    sourceFetchedAt: number | undefined,
  ): void {
    const serviceName = query.desc.serviceName
    const service = this.#ensure(serviceName)
    // Only an answer a trusted slice vouches for settles what the query owed. One read
    // from a pending optimistic create alone leaves the query still owing a server read.
    if (sourceSyncedAt !== undefined) {
      service.queryRequiredAt.delete(query.queryId)
      service.querySyncedAt.set(query.queryId, service.seq)
    }
    if (!sourceSliceKey || sourceSyncedAt === undefined) return
    const slice = this.registerQuery(query)
    if (!slice || slice.key === sourceSliceKey) return
    slice.rowIds = new Set(query.rows.ids)
    slice.syncedAt = Math.max(slice.syncedAt ?? -Infinity, sourceSyncedAt)
    if (sourceFetchedAt !== undefined) slice.fetchedAt = sourceFetchedAt
  }

  /** Record a cache-seeded query's initial `syncedAt` (when vouched for by a trusted slice). */
  recordSeed<TMeta extends Record<string, unknown>>(
    query: Query<unknown, TMeta, unknown>,
    seed: { syncedAt?: number | undefined; fetchedAt?: number | undefined; sliceKey?: string },
  ): void {
    const slice = this.registerQuery(query)
    if (seed.syncedAt === undefined) return
    const service = this.#ensure(query.desc.serviceName)
    service.querySyncedAt.set(query.queryId, service.seq)
    if (slice && seed.sliceKey && slice.key !== seed.sliceKey) {
      slice.rowIds = new Set(query.rows.ids)
      slice.syncedAt = Math.max(slice.syncedAt ?? -Infinity, seed.syncedAt)
      if (seed.fetchedAt !== undefined) slice.fetchedAt = seed.fetchedAt
    }
  }

  /**
   * Apply an event to every slice's membership on `serviceName`. Only events and a
   * slice's own responses change its membership. A row value learned from another
   * query's fetch does not: that response may be older than the slice, and a row it
   * removed here could never be added back. Reads filter a slice's rows through their
   * own matcher, so a row that no longer matches is not shown either way.
   *
   * Returns the owners of slices that took a row on no new evidence (see
   * `isUnprovenJoin`): they show it, and must ask the server.
   */
  applyVisibleEvent(serviceName: string, event: ProcessedCacheEvent, item: unknown): string[] {
    const service = this.#services.get(serviceName)
    if (!service) return []
    const { type, itemId } = event
    const unproven: string[] = []
    for (const slice of service.slices.values()) {
      if (slice.syncedAt === undefined) continue
      if (type === 'removed') {
        slice.rowIds.delete(itemId)
        continue
      }
      const match = slice.matches(item)
      if (match === false) slice.rowIds.delete(itemId)
      else if (match === true && !slice.rowIds.has(itemId)) {
        slice.rowIds.add(itemId)
        if (isUnprovenJoin(event, slice.matches)) unproven.push(...slice.owners)
      }
    }
    return unproven
  }

  /** Recompute a slice's `rowIds` from a set of visible entities (e.g. after DevTools local edit). */
  refreshSliceFromEntities(
    serviceName: string,
    itemId: EntityKey,
    item: unknown | undefined,
  ): void {
    const service = this.#services.get(serviceName)
    if (!service) return
    for (const slice of service.slices.values()) {
      if (slice.syncedAt === undefined) continue
      if (item === undefined) {
        slice.rowIds.delete(itemId)
      } else if (slice.matches(item) === true) {
        slice.rowIds.add(itemId)
      } else {
        slice.rowIds.delete(itemId)
      }
    }
  }

  /** Register `queryId` to wake when `sliceKey`'s current in-flight fetch settles. */
  addWaiter(serviceName: string, sliceKey: string, queryId: string): void {
    const service = this.#ensure(serviceName)
    let waiters = service.waiters.get(sliceKey)
    if (!waiters) service.waiters.set(sliceKey, (waiters = new Set()))
    waiters.add(queryId)
  }

  /** Drain and return all queries waiting on `sliceKey`. */
  releaseWaiters(serviceName: string, sliceKey: string): string[] {
    const service = this.#services.get(serviceName)
    if (!service) return []
    return this.#takeWaiters(service, sliceKey)
  }

  /** Return all trusted slices for `serviceName` (root first, then broadest). */
  trustedSlices(serviceName: string): CoverageSlice[] {
    const service = this.#services.get(serviceName)
    if (!service) return []
    const trusted: CoverageSlice[] = []
    for (const slice of service.slices.values()) {
      if (this.isSliceTrusted(serviceName, slice)) trusted.push(slice)
    }
    return trusted
  }

  /** Return the trusted root slice for `serviceName`, if one exists and is trusted. */
  trustedRoot(serviceName: string): CoverageSlice | null {
    const service = this.#services.get(serviceName)
    if (!service) return null
    for (const slice of service.slices.values()) {
      if (slice.isRoot && this.isSliceTrusted(serviceName, slice)) return slice
    }
    return null
  }

  /**
   * Find a trusted slice covering a `find` query.
   *
   * Strictly broader slices always cover `query`. A slice that `query` itself owns
   * only covers `query` when `allowOwnSlice` is true (e.g. a twin mounting, waking
   * from a wait, or recomputing after another owner refreshed their shared slice).
   */
  coveringSliceForFind<TMeta extends Record<string, unknown>>(
    query: CoverageQuery<TMeta>,
    trusted?: readonly CoverageSlice[],
    allowOwnSlice = true,
  ): CoverageSlice | null {
    const serviceName = query.desc.serviceName
    const slices = trusted ?? this.trustedSlices(serviceName)
    let match: CoverageSlice | null = null
    for (const slice of slices) {
      if (!queryNarrowsSlice(query, slice)) continue
      const isOwn = slice.owners.has(query.queryId)
      if (isOwn && !allowOwnSlice) continue
      if (slice.isRoot) return slice
      if (!match || !isOwn) {
        match = slice
      }
    }
    return match
  }

  /** Whether `queryId` already reflects its own slice's latest server sync. */
  isAtOwnSliceSync(serviceName: string, queryId: string): boolean {
    const service = this.#services.get(serviceName)
    const sliceKey = service?.querySliceKey.get(queryId)
    const slice = sliceKey ? service?.slices.get(sliceKey) : undefined
    if (!service || !slice || slice.syncedAt === undefined) return false
    const querySynced = service.querySyncedAt.get(queryId)
    return querySynced !== undefined && querySynced >= slice.syncedAt
  }

  /** Find a trusted slice holding `id` for a `get` query. */
  coveringSliceForGet(serviceName: string, id: ItemId): CoverageSlice | null {
    const key = entityKey(id)
    let best: CoverageSlice | null = null
    for (const slice of this.trustedSlices(serviceName)) {
      if (!slice.rowIds.has(key)) continue
      if (!best || (slice.syncedAt ?? -Infinity) > (best.syncedAt ?? -Infinity)) {
        best = slice
      }
    }
    return best
  }

  /**
   * Find a warm slice currently refetching from the server that will vouch for `query`
   * when its request lands (so `query` can wait instead of issuing a duplicate request).
   */
  landingSlice<TMeta extends Record<string, unknown>>(
    query: CoverageQuery<TMeta>,
    serviceState: ServiceState<TMeta>,
    inFlightSyncedAt: (queryId: string) => number | undefined,
  ): CoverageSlice | null {
    const serviceName = query.desc.serviceName
    const service = this.#services.get(serviceName)
    if (!service) return null

    const lands = (slice: CoverageSlice): boolean => {
      // A slice on its first cold load is not waited for: cold reads load too.
      if (slice.syncedAt === undefined || slice.owners.size === 0) return false
      const required = Math.max(service.trustedFrom, slice.requiredAt)
      for (const ownerId of slice.owners) {
        if (ownerId === query.queryId) continue
        const startedAt = inFlightSyncedAt(ownerId)
        if (startedAt !== undefined && startedAt >= required) return true
      }
      return false
    }

    if (query.desc.method === 'get') {
      const config = query.config as GetQueryConfig<unknown, unknown>
      if (
        query.maintenance.classification !== 'get' ||
        config.server ||
        config.fetchPolicy === 'network-only'
      ) {
        return null
      }
      const key = entityKey(query.desc.resourceId)
      const entity = serviceState.entities.get(key)
      if (entity === undefined) return null
      const q = queryOfParams(query.desc.params)
      if (q && Object.keys(q).length > 0 && query.maintenance.matchesLocal(entity) !== true) {
        return null
      }
      for (const slice of service.slices.values()) {
        if (slice.rowIds.has(key) && lands(slice)) return slice
      }
      return null
    }

    const config = query.config as FindQueryConfig<unknown, unknown>
    if (
      query.desc.page ||
      config.fetchPolicy === 'network-only' ||
      query.serverDecided ||
      query.maintenance.classification === 'server-authoritative' ||
      (!query.maintenance.compare && !config.allPages)
    ) {
      return null
    }
    for (const slice of service.slices.values()) {
      if (queryNarrowsSlice(query, slice) && lands(slice)) return slice
    }
    return null
  }

  /** Whether a removed `get` error is confirmed absent by a trusted root slice. */
  isGetConfirmedRemoved<TMeta extends Record<string, unknown>>(
    query: Query<unknown, TMeta, unknown>,
    serviceState: ServiceState<TMeta>,
  ): boolean {
    if (query.desc.method !== 'get' || !isItemRemovedError(query.state.error)) return false
    const root = this.trustedRoot(query.desc.serviceName)
    if (!root) return false
    const key = entityKey(query.desc.resourceId)
    return !serviceState.entities.has(key) && !root.rowIds.has(key)
  }

  /** Check whether `query` is eligible to be recomputed from a covering slice. */
  canReapply<TMeta extends Record<string, unknown>>(
    query: Query<unknown, TMeta, unknown>,
  ): boolean {
    return (
      query.desc.method === 'find' &&
      queryPolicy(query.maintenance).mergeEvents &&
      query.state.status === 'success'
    )
  }

  #ensure(serviceName: string): ServiceCoverage {
    let service = this.#services.get(serviceName)
    if (!service) {
      service = {
        seq: 0,
        trustedFrom: 0,
        slices: new Map(),
        querySliceKey: new Map(),
        querySyncedAt: new Map(),
        queryRequiredAt: new Map(),
        waiters: new Map(),
      }
      this.#services.set(serviceName, service)
    }
    return service
  }

  #takeWaiters(service: ServiceCoverage, sliceKey: string): string[] {
    const waiters = service.waiters.get(sliceKey)
    if (!waiters || waiters.size === 0) return []
    service.waiters.delete(sliceKey)
    return [...waiters]
  }
}
