import type { QueryResponse } from '../adapters/adapter.js'
import type { CoverageLedger, CoverageQuery, CoverageSlice } from './coverageLedger.js'
import { queryPolicy } from './queryMaintenance.js'
import { commitQuery } from './queryRows.js'
import {
  entityKey,
  queryOfParams,
  type EntityKey,
  type FindQueryConfig,
  type GetQueryConfig,
  type ItemId,
  type Query,
  type ServiceState,
} from './queryTypes.js'
import { sameValue } from './valueEquality.js'
import { windowLimit } from './windowMaintenance.js'

export interface LocalReadContext<TMeta extends Record<string, unknown>> {
  readonly coverage: CoverageLedger
  service(serviceName: string): ServiceState<TMeta> | undefined
  /** The `seq` the query's fetch in flight read when it started, if one is in flight. */
  inFlightSyncedAt(queryId: string): number | undefined
  hasOptimisticCreate(serviceName: string, id: ItemId): boolean
  /** Whether `field` holds the id the service's entity cache is keyed by. */
  isIdField(serviceName: string, field: string): boolean
  now(): number
  findMeta(window: { total: number; limit: number; skip: number }): TMeta
}

type Compare = NonNullable<Query['maintenance']['compare']>

/** A read answered from local state, and the slice/seq it is known current as of. */
export interface LocalAnswer<TMeta> {
  response: QueryResponse<unknown, TMeta | undefined>
  syncedAt: number | undefined
  fetchedAt?: number | undefined
  /** The coverage slice the answer was projected from, for a find. */
  sliceKey?: string
}

/**
 * How a reconcile can be answered: from a trusted slice now, by waiting on a
 * slice whose server fetch is already out, confirmed removed by the root, or via network.
 */
export type ReconcilePlan<TMeta> =
  | { kind: 'local'; answer: LocalAnswer<TMeta> }
  | { kind: 'wait'; sliceKey: string }
  /** A get already showing that its row is gone, which the trusted root confirms. */
  | { kind: 'removed' }
  | { kind: 'network' }

/** How a query starts when local state already holds its answer. */
export interface CacheSeed<TMeta> {
  data: unknown
  /** Absent for gets, which carry no meta. */
  meta?: TMeta
  /** When the seeded rows were last fetched; undefined when no settled query vouches for them. */
  fetchedAt: number | undefined
  /** The `seq` the rows are current as of, when a trusted slice answered them. */
  syncedAt?: number | undefined
  sliceKey?: string
}

/**
 * The cached row a get would return, when local state can decide that. Null
 * whenever the local answer would be an error (missing row or failed predicate)
 * so the server's real error shape is preserved.
 */
function cachedGetRow<TMeta extends Record<string, unknown>>(
  query: CoverageQuery<TMeta>,
  ctx: LocalReadContext<TMeta>,
): { service: ServiceState<TMeta>; id: ItemId; entity: unknown } | null {
  const desc = query.desc
  if (desc.method !== 'get') return null
  if (query.maintenance.classification !== 'get') return null
  const config = query.config as GetQueryConfig<unknown, unknown>
  if (config.server || config.fetchPolicy === 'network-only') return null

  const service = ctx.service(desc.serviceName)
  const entity = service?.entities.get(entityKey(desc.resourceId))
  if (!service || entity === undefined) return null

  const q = queryOfParams(desc.params)
  if (q && Object.keys(q).length > 0 && query.maintenance.matchesLocal(entity) !== true) {
    return null
  }
  return { service, id: desc.resourceId, entity }
}

/**
 * Seed a newly materialized query from cached rows so it starts warm without a
 * loading state or Suspense fallback.
 */
export function seedFromCache<TMeta extends Record<string, unknown>>(
  query: CoverageQuery<TMeta>,
  ctx: LocalReadContext<TMeta>,
): CacheSeed<TMeta> | null {
  if (query.config.skip || queryPolicy(query.maintenance).rowSource !== 'entities') return null
  if (query.desc.method === 'get') {
    const cached = cachedGetRow(query, ctx)
    if (!cached) return null
    const slice = ctx.coverage.coveringSliceForGet(query.desc.serviceName, cached.id)
    const fetchedAt =
      slice?.fetchedAt ?? rowFetchedAt(cached.service, query.desc.serviceName, cached.id, ctx)
    return {
      data: cached.entity,
      fetchedAt,
      ...(slice ? { syncedAt: slice.syncedAt } : {}),
    }
  }
  return seedCoveredFind(query, ctx) ?? seedPinnedFind(query, ctx)
}

/** When a settled, synced query last fetched this row, or undefined when none vouches for it. */
function rowFetchedAt<TMeta extends Record<string, unknown>>(
  service: ServiceState<TMeta>,
  serviceName: string,
  id: ItemId,
  ctx: LocalReadContext<TMeta>,
): number | undefined {
  let fetchedAt: number | undefined
  for (const queryId of service.itemQueryIndex.get(entityKey(id)) ?? []) {
    const owner = service.queries.get(queryId)
    if (
      owner?.fetchedAt === undefined ||
      owner.state.status !== 'success' ||
      owner.state.error !== null ||
      owner.maintenance.isProjection ||
      queryPolicy(owner.maintenance).responseMode === 'snapshot' ||
      !ctx.coverage.isQuerySynced(serviceName, queryId)
    ) {
      continue
    }
    if (fetchedAt === undefined || owner.fetchedAt > fetchedAt) fetchedAt = owner.fetchedAt
  }
  return fetchedAt
}

/**
 * Answer a read locally when a trusted slice in `CoverageLedger` covers it
 * (or for a pending optimistic create on `get`).
 */
export function readLocal<TMeta extends Record<string, unknown>>(
  query: Query<unknown, TMeta, unknown>,
  ctx: LocalReadContext<TMeta>,
  {
    slices,
    allowOwnSlice = true,
  }: { slices?: readonly CoverageSlice[]; allowOwnSlice?: boolean } = {},
): LocalAnswer<TMeta> | null {
  if (query.desc.method === 'get') return readLocalGet(query, ctx)
  const compare = localFindOrder(query)
  const service = ctx.service(query.desc.serviceName)
  if (!compare || !service) return null
  const slice = ctx.coverage.coveringSliceForFind(query, slices, allowOwnSlice)
  if (!slice) return null
  const selected = selectFind(
    query,
    { service, ids: slice.rowIds, compare },
    windowLimit(query),
    ctx,
  )
  return (
    selected && {
      response: selected,
      syncedAt: slice.syncedAt,
      fetchedAt: slice.fetchedAt,
      sliceKey: slice.key,
    }
  )
}

function readLocalGet<TMeta extends Record<string, unknown>>(
  query: Query<unknown, TMeta, unknown>,
  ctx: LocalReadContext<TMeta>,
): LocalAnswer<TMeta> | null {
  const cached = cachedGetRow(query, ctx)
  if (!cached) return null
  const response = { data: cached.entity } as QueryResponse<unknown, TMeta | undefined>
  const slice = ctx.coverage.coveringSliceForGet(query.desc.serviceName, cached.id)
  if (slice) return { response, syncedAt: slice.syncedAt, fetchedAt: slice.fetchedAt }
  if (
    queryPolicy(query.maintenance).mergeEvents &&
    ctx.hasOptimisticCreate(query.desc.serviceName, cached.id)
  ) {
    return { response, syncedAt: undefined }
  }
  return null
}

/**
 * Single decision gate (Invariant I5) for settling a reconcile:
 * answer locally from a trusted slice, wait on a refetching slice, confirm
 * removal via the root slice, or fetch from the server.
 */
export function planReconcile<TMeta extends Record<string, unknown>>(
  query: Query<unknown, TMeta, unknown>,
  ctx: LocalReadContext<TMeta>,
): ReconcilePlan<TMeta> {
  const answer = readLocal(query, ctx)
  if (answer) return { kind: 'local', answer }
  const service = ctx.service(query.desc.serviceName)
  if (service && ctx.coverage.isGetConfirmedRemoved(query, service)) {
    return { kind: 'removed' }
  }
  const landing =
    service && ctx.coverage.landingSlice(query, service, queryId => ctx.inFlightSyncedAt(queryId))
  return landing ? { kind: 'wait', sliceKey: landing.key } : { kind: 'network' }
}

/** Commit a local projection onto `query` and record its coverage derivation. */
export function commitLocalAnswer<TMeta extends Record<string, unknown>>(
  service: ServiceState<TMeta>,
  query: Query<unknown, TMeta, unknown>,
  answer: LocalAnswer<TMeta>,
  coverage: CoverageLedger,
): 'changed' | 'unchanged' {
  const { data, meta } = answer.response as { data: unknown; meta?: TMeta }
  const previous = query.state.data
  const same =
    query.state.status === 'success' &&
    (Array.isArray(previous) && Array.isArray(data)
      ? previous.length === data.length && previous.every((row, index) => row === data[index])
      : previous === data) &&
    (meta === undefined || sameValue(query.state.meta, meta))
  if (!same) {
    commitQuery(service, {
      ...query,
      state: {
        status: 'success',
        data,
        meta: meta ?? query.state.meta,
        isFetching: query.state.isFetching,
        error: null,
      },
    })
  }
  const live = service.queries.get(query.queryId) ?? query
  coverage.commitLocalQuery(live, answer.sliceKey, answer.syncedAt, answer.fetchedAt)
  return same ? 'unchanged' : 'changed'
}

export function hasCoveredFindSource<TMeta extends Record<string, unknown>>(
  query: Query<unknown, TMeta, unknown>,
  ctx: LocalReadContext<TMeta>,
  slices?: readonly CoverageSlice[],
): boolean {
  if (query.desc.method !== 'find' || !localFindOrder(query)) return false
  return ctx.coverage.coveringSliceForFind(query, slices, true) !== null
}

/** Recompute a find purely from its covering slice when one is trusted. */
export function reapplyCoveredFind<TMeta extends Record<string, unknown>>(
  service: ServiceState<TMeta>,
  query: Query<unknown, TMeta>,
  ctx: LocalReadContext<TMeta>,
  slices?: readonly CoverageSlice[],
): 'unavailable' | 'unchanged' | 'changed' {
  if (!ctx.coverage.canReapply(query)) return 'unavailable'
  const answer = readLocal(query, ctx, { ...(slices ? { slices } : {}), allowOwnSlice: true })
  return answer ? commitLocalAnswer(service, query, answer, ctx.coverage) : 'unavailable'
}

function localFindOrder<TMeta extends Record<string, unknown>>(
  query: CoverageQuery<TMeta>,
): Compare | null {
  if (query.desc.method !== 'find' || query.desc.page) return null
  const config = query.config as FindQueryConfig<unknown, unknown>
  if (config.fetchPolicy === 'network-only') return null
  if (query.serverDecided || query.maintenance.classification === 'server-authoritative')
    return null
  if (query.maintenance.compare) return query.maintenance.compare
  return config.allPages ? keepOrder : null
}

/** Keep an unordered `.all()`'s existing row order so rows don't jump on updates. */
function keepShownOrder<TMeta extends Record<string, unknown>>(
  query: CoverageQuery<TMeta>,
  service: ServiceState<TMeta>,
  rows: unknown[],
): void {
  const shown = 'rows' in query ? (query as Query<unknown, TMeta, unknown>).rows.ids : []
  if (shown.length === 0) return
  const position = new Map(shown.map((id, index) => [id, index]))
  const rank = (row: unknown): number => {
    const id = service.getId(row)
    return (id === undefined ? undefined : position.get(entityKey(id))) ?? shown.length
  }
  rows.sort((a, b) => rank(a) - rank(b))
}

function keepOrder(): number {
  return 0
}

/** Filter, order, and window candidate rows from a complete slice. */
function selectFind<TMeta extends Record<string, unknown>>(
  query: CoverageQuery<TMeta>,
  source: { service: ServiceState<TMeta>; ids: Iterable<EntityKey>; compare: Compare },
  limit: number | undefined,
  ctx: LocalReadContext<TMeta>,
): { data: unknown[]; meta: TMeta } | null {
  const config = query.config as FindQueryConfig<unknown, unknown>
  const { matchesLocal, skip: windowSkip } = query.maintenance
  const skip = config.allPages ? 0 : windowSkip
  const rows: unknown[] = []
  for (const id of source.ids) {
    const entity = source.service.entities.get(id)
    if (entity === undefined) continue
    const match = matchesLocal(entity)
    if (match === 'unknown') return null
    if (match) rows.push(entity)
  }
  rows.sort(source.compare)
  if (source.compare === keepOrder) keepShownOrder(query, source.service, rows)
  const total = rows.length
  const data = rows.slice(skip, limit !== undefined ? skip + limit : undefined)
  return {
    data,
    meta: ctx.findMeta({ total, limit: limit ?? total, skip }),
  }
}

function seedCoveredFind<TMeta extends Record<string, unknown>>(
  query: CoverageQuery<TMeta>,
  ctx: LocalReadContext<TMeta>,
): CacheSeed<TMeta> | null {
  const compare = localFindOrder(query)
  const service = ctx.service(query.desc.serviceName)
  if (!compare || !service) return null
  const config = query.config as FindQueryConfig<unknown, unknown>
  const limit = config.allPages ? undefined : query.maintenance.limit
  const slice = ctx.coverage.coveringSliceForFind(query, undefined, true)
  if (slice) {
    const selected = selectFind(query, { service, ids: slice.rowIds, compare }, limit, ctx)
    return (
      selected && {
        ...selected,
        fetchedAt: slice.fetchedAt,
        syncedAt: slice.syncedAt,
        sliceKey: slice.key,
      }
    )
  }
  // A slice refetching after it may have gone stale: seed from its rows without
  // vouching for freshness so the read waits for the slice to land.
  const landing = ctx.coverage.landingSlice(query, service, queryId =>
    ctx.inFlightSyncedAt(queryId),
  )
  if (!landing) return null
  const selected = selectFind(query, { service, ids: landing.rowIds, compare }, limit, ctx)
  return selected && { ...selected, fetchedAt: undefined }
}

function pinnedIds<TMeta extends Record<string, unknown>>(
  query: CoverageQuery<TMeta>,
  ctx: LocalReadContext<TMeta>,
): { field: string; ids: ItemId[] } | null {
  const isId = (value: unknown): value is ItemId =>
    typeof value === 'string' || typeof value === 'number'
  for (const [field, value] of Object.entries(queryOfParams(query.desc.params) ?? {})) {
    if (!ctx.isIdField(query.desc.serviceName, field)) continue
    if (isId(value)) return { field, ids: [value] }
    if (value === null || typeof value !== 'object') return null
    const { $in, ...rest } = value as { $in?: unknown }
    return Array.isArray($in) && $in.every(isId) && Object.keys(rest).length === 0
      ? { field, ids: $in }
      : null
  }
  return null
}

function seedPinnedFind<TMeta extends Record<string, unknown>>(
  query: CoverageQuery<TMeta>,
  ctx: LocalReadContext<TMeta>,
): CacheSeed<TMeta> | null {
  const compare = localFindOrder(query)
  const service = ctx.service(query.desc.serviceName)
  if (!compare || !service || !(query.config as FindQueryConfig<unknown, unknown>).allPages) {
    return null
  }
  const pinned = pinnedIds(query, ctx)
  if (!pinned) return null
  const { field, ids } = pinned
  const isCached = (id: ItemId) =>
    (service.entities.get(entityKey(id)) as Record<string, unknown> | undefined)?.[field] === id
  if (!ids.every(isCached)) return null

  const selected = selectFind(
    query,
    { service, ids: new Set(ids.map(entityKey)), compare },
    undefined,
    ctx,
  )
  if (!selected) return null
  let fetchedAt = ids.length === 0 ? ctx.now() : undefined
  for (const id of ids) {
    const rowAt = rowFetchedAt(service, query.desc.serviceName, id, ctx)
    if (rowAt === undefined) return { ...selected, fetchedAt: undefined }
    fetchedAt = Math.min(fetchedAt ?? rowAt, rowAt)
  }
  return { ...selected, fetchedAt }
}
