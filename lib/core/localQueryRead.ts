import type { QueryResponse } from '../adapters/adapter.js'
import { queryPolicy } from './queryMaintenance.js'
import { commitQuery } from './queryRows.js'
import type { SyncLedger } from './syncLedger.js'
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

/** The parts of a query a local read needs, available before the query is stored. */
export type ReadableQuery<TMeta extends Record<string, unknown> = Record<string, unknown>> = Pick<
  Query<unknown, TMeta, unknown>,
  'queryId' | 'desc' | 'config' | 'maintenance'
>

export interface LocalReadContext<TMeta extends Record<string, unknown>> {
  readonly sync: SyncLedger
  service(serviceName: string): ServiceState<TMeta> | undefined
  hasOptimisticCreate(serviceName: string, id: ItemId): boolean
  /** Whether `field` holds the id the service's entity cache is keyed by. */
  isIdField(serviceName: string, field: string): boolean
  now(): number
  findMeta(window: { total: number; limit: number; skip: number }): TMeta
}

type Compare = NonNullable<Query['maintenance']['compare']>

/** A get answered from a row the client created and the server has not confirmed yet. */
export interface LocalAnswer<TMeta> {
  response: QueryResponse<unknown, TMeta | undefined>
}

/** How a query starts when local state already holds its answer. */
export interface CacheSeed<TMeta> {
  data: unknown
  /** Absent for gets, which carry no meta. */
  meta?: TMeta
  /** When the seeded rows were last fetched; undefined when no settled query vouches for them. */
  fetchedAt: number | undefined
}

/**
 * The cached row a get would return, when local state can decide that. Null
 * whenever the local answer would be an error (missing row or failed predicate)
 * so the server's real error shape is preserved.
 */
function cachedGetRow<TMeta extends Record<string, unknown>>(
  query: ReadableQuery<TMeta>,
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
  query: ReadableQuery<TMeta>,
  ctx: LocalReadContext<TMeta>,
): CacheSeed<TMeta> | null {
  if (query.config.skip || queryPolicy(query.maintenance).rowSource !== 'entities') return null
  if (query.desc.method === 'get') {
    const cached = cachedGetRow(query, ctx)
    if (!cached) return null
    return {
      data: cached.entity,
      fetchedAt: rowFetchedAt(cached.service, query.desc.serviceName, cached.id, ctx),
    }
  }
  return seedPinnedFind(query, ctx)
}

/** When a settled, synced query last fetched this row, or undefined when none vouches for it. */
function rowFetchedAt<TMeta extends Record<string, unknown>>(
  service: ServiceState<TMeta>,
  serviceName: string,
  id: ItemId,
  ctx: LocalReadContext<TMeta>,
): number | undefined {
  let fetchedAt: number | undefined
  for (const owner of rowOwners(service, id)) {
    if (!ctx.sync.isQuerySynced(serviceName, owner.queryId)) continue
    if (fetchedAt === undefined || owner.fetchedAt! > fetchedAt) fetchedAt = owner.fetchedAt
  }
  return fetchedAt
}

/** The settled live queries whose own server answer holds this row. */
function* rowOwners<TMeta extends Record<string, unknown>>(
  service: ServiceState<TMeta>,
  id: ItemId,
): Generator<Query<unknown, TMeta, unknown>> {
  for (const queryId of service.itemQueryIndex.get(entityKey(id)) ?? []) {
    const owner = service.queries.get(queryId)
    if (
      owner?.fetchedAt !== undefined &&
      owner.state.status === 'success' &&
      owner.state.error === null &&
      !owner.maintenance.isProjection &&
      queryPolicy(owner.maintenance).responseMode !== 'snapshot'
    ) {
      yield owner
    }
  }
}

/**
 * For a get that owes a refetch: whether another query's answer already brought its
 * row back from the server since the get was asked to check.
 *
 * Returns the count that answer was requested at, `'unconfirmed'` when the row is
 * cached but nothing has confirmed it since, and null when the get can't be read from
 * a cached row at all.
 */
export function confirmedGet<TMeta extends Record<string, unknown>>(
  query: Query<unknown, TMeta, unknown>,
  ctx: LocalReadContext<TMeta>,
): number | 'unconfirmed' | null {
  if (query.state.status !== 'success' || query.state.error !== null) return null
  const cached = cachedGetRow(query, ctx)
  if (!cached) return null
  let confirmedAt: number | undefined
  for (const owner of rowOwners(cached.service, cached.id)) {
    if (owner.queryId === query.queryId) continue
    const at = ctx.sync.answeredSince(query.desc.serviceName, owner.queryId, query.queryId)
    if (at !== undefined && (confirmedAt === undefined || at > confirmedAt)) confirmedAt = at
  }
  return confirmedAt ?? 'unconfirmed'
}

/**
 * Answer a get from a row the client created and the server has not confirmed yet:
 * asking the server for it would fail.
 */
export function readLocal<TMeta extends Record<string, unknown>>(
  query: Query<unknown, TMeta, unknown>,
  ctx: LocalReadContext<TMeta>,
): LocalAnswer<TMeta> | null {
  const cached = cachedGetRow(query, ctx)
  if (
    !cached ||
    !queryPolicy(query.maintenance).mergeEvents ||
    !ctx.hasOptimisticCreate(query.desc.serviceName, cached.id)
  ) {
    return null
  }
  return { response: { data: cached.entity } as QueryResponse<unknown, TMeta | undefined> }
}

/** Commit a local answer onto `query`. */
export function commitLocalAnswer<TMeta extends Record<string, unknown>>(
  service: ServiceState<TMeta>,
  query: Query<unknown, TMeta, unknown>,
  answer: LocalAnswer<TMeta>,
): 'changed' | 'unchanged' {
  const { data } = answer.response
  if (query.state.status === 'success' && query.state.data === data) return 'unchanged'
  commitQuery(service, {
    ...query,
    state: {
      status: 'success',
      data,
      meta: query.state.meta,
      isFetching: query.state.isFetching,
      error: null,
    },
  })
  return 'changed'
}

function localFindOrder<TMeta extends Record<string, unknown>>(
  query: ReadableQuery<TMeta>,
): Compare | null {
  if (query.desc.method !== 'find' || query.desc.page) return null
  const config = query.config as FindQueryConfig<unknown, unknown>
  if (config.fetchPolicy === 'network-only') return null
  if (query.maintenance.classification === 'server-authoritative') return null
  if (query.maintenance.compare) return query.maintenance.compare
  return config.allPages ? keepOrder : null
}

function keepOrder(): number {
  return 0
}

/** Filter, order, and window candidate rows from a complete slice. */
function selectFind<TMeta extends Record<string, unknown>>(
  query: ReadableQuery<TMeta>,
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
  const total = rows.length
  const data = rows.slice(skip, limit !== undefined ? skip + limit : undefined)
  return {
    data,
    meta: ctx.findMeta({ total, limit: limit ?? total, skip }),
  }
}

function pinnedIds<TMeta extends Record<string, unknown>>(
  query: ReadableQuery<TMeta>,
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
  query: ReadableQuery<TMeta>,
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
