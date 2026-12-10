import type { QueryResponse } from '../adapters/adapter.js'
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
  service(serviceName: string): ServiceState<TMeta> | undefined
  isReconciliationOwed(queryId: string): boolean
  hasOptimisticCreate(serviceName: string, id: ItemId): boolean
  /** Whether `field` holds the id the service's entity cache is keyed by. */
  isIdField(serviceName: string, field: string): boolean
  now(): number
  findMeta(window: { total: number; limit: number; skip: number }): TMeta
}

/** What local reads need of a query; available before the query is first stored. */
type LocalQuery<TMeta extends Record<string, unknown>> = Pick<
  Query<unknown, TMeta, unknown>,
  'queryId' | 'desc' | 'config' | 'maintenance'
>

type Compare = NonNullable<Query['maintenance']['compare']>

/** How a query starts when local state already holds its answer. */
export interface CacheSeed<TMeta> {
  data: unknown
  /** Absent for gets, which carry no meta. */
  meta?: TMeta
  /** When the seeded rows were last fetched; undefined when no settled query vouches for them. */
  fetchedAt: number | undefined
}

/**
 * The cached row a get would return, when local state can decide that. Conditions
 * (`.get(id).where(...)`) evaluate locally when they're locally decidable — same
 * matcher, same custom-operator registry as finds.
 *
 * Null whenever the local answer would be an *error*: a missing entity or a present
 * entity failing the predicate. Those cases are rare, a roundtrip there is cheap,
 * and the server's error carries the adapter's real error shape (which apps match
 * on) rather than a synthesized one. Non-local conditions (`$regex`),
 * `network-only`, and `.server()` reads always go out.
 */
function cachedGetRow<TMeta extends Record<string, unknown>>(
  query: LocalQuery<TMeta>,
  ctx: LocalReadContext<TMeta>,
): { service: ServiceState<TMeta>; id: ItemId; entity: unknown } | null {
  const desc = query.desc
  if (desc.method !== 'get') return null
  // Gets with non-local conditions are stored as 'server-authoritative' at
  // materialize time — never answered locally.
  if (query.maintenance.classification !== 'get') return null
  const config = query.config as GetQueryConfig<unknown, unknown>
  if (config.server || config.fetchPolicy === 'network-only') return null

  const service = ctx.service(desc.serviceName)
  const entity = service?.entities.get(entityKey(desc.resourceId))
  if (!service || entity === undefined) return null

  const q = queryOfParams(desc.params)
  // classification === 'get' guarantees the conditions are locally evaluable.
  if (q && Object.keys(q).length > 0 && query.maintenance.matchesLocal(entity) !== true) {
    return null
  }
  return { service, id: desc.resourceId, entity }
}

/**
 * A query that reads from the entity cache starts from the rows other queries
 * already loaded, with no loading state and no Suspense fallback: finds and gets
 * return the same full objects, so a row a list fetched is the row a get or a
 * relation leaf would fetch.
 *
 * - A get starts from its cached row.
 * - A find on a materialized service starts from the local answer its fetch would
 *   be given anyway.
 * - An `.all()` find pinned to ids (`{ id: { $in: [...] } }`, the shape of a `one`
 *   relation's leaf) starts from those rows when every one of them is cached.
 *
 * The seed is exactly as fresh as the queries that loaded its rows, so `staleTime`
 * decides, as for any warm query, whether to revalidate in the background.
 */
export function seedFromCache<TMeta extends Record<string, unknown>>(
  query: LocalQuery<TMeta>,
  ctx: LocalReadContext<TMeta>,
): CacheSeed<TMeta> | null {
  if (query.config.skip || queryPolicy(query.maintenance).rowSource !== 'entities') return null
  if (query.desc.method === 'get') {
    const cached = cachedGetRow(query, ctx)
    return (
      cached && { data: cached.entity, fetchedAt: rowFetchedAt(cached.service, cached.id, ctx) }
    )
  }
  return seedMaterializedFind(query, ctx) ?? seedPinnedFind(query, ctx)
}

/** When a settled query last fetched this row, or undefined when none vouches for it. */
function rowFetchedAt<TMeta extends Record<string, unknown>>(
  service: ServiceState<TMeta>,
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
      // A projection lists the row without ever writing its entity, and a snapshot is
      // not reconciled after missed events: neither knows how current the row is.
      owner.maintenance.isProjection ||
      queryPolicy(owner.maintenance).responseMode === 'snapshot' ||
      ctx.isReconciliationOwed(queryId)
    ) {
      continue
    }
    if (fetchedAt === undefined || owner.fetchedAt > fetchedAt) fetchedAt = owner.fetchedAt
  }
  return fetchedAt
}

/**
 * Answer a get's fetch without a roundtrip when local state is authoritative for
 * its row. Pending optimistic creates are readable before the server acknowledges
 * them. Otherwise the service must be fully materialized (an `.all()` query
 * succeeded): the entity cache is the complete row set, so a present entity is
 * the answer — realtime events, the reconnect sweep, and complete-set fetch diffs
 * keep it fresh, the same soundness argument local finds rely on.
 */
export function tryLocalGet<TMeta extends Record<string, unknown>>(
  query: Query<unknown, TMeta, unknown>,
  ctx: LocalReadContext<TMeta>,
): QueryResponse<unknown, TMeta | undefined> | null {
  const cached = cachedGetRow(query, ctx)
  if (!cached) return null
  const { service, id, entity } = cached
  const materializedRoot = service.materialized
    ? service.queries.get(service.materialized.queryId)
    : undefined
  const hasFreshMaterializedMember =
    materializedRoot?.state.status === 'success' &&
    materializedRoot.state.error === null &&
    !ctx.isReconciliationOwed(materializedRoot.queryId) &&
    (service.itemQueryIndex.get(entityKey(id))?.has(materializedRoot.queryId) ?? false)
  if (
    !hasFreshMaterializedMember &&
    (!queryPolicy(query.maintenance).mergeEvents ||
      !ctx.hasOptimisticCreate(query.desc.serviceName, id))
  ) {
    return null
  }
  return { data: entity } as QueryResponse<unknown, TMeta | undefined>
}

export function hasMaterializedFindSource<TMeta extends Record<string, unknown>>(
  query: Query<unknown, TMeta, unknown>,
  ctx: LocalReadContext<TMeta>,
): boolean {
  return materializedFindSource(query, ctx) !== null
}

/**
 * The comparator of a find local state may answer: unpaged, matched locally, and
 * ordered, so the local rows come out in the server's order.
 */
function localFindOrder<TMeta extends Record<string, unknown>>(
  query: LocalQuery<TMeta>,
): Compare | null {
  if (query.desc.method !== 'find' || query.desc.page) return null
  const config = query.config as FindQueryConfig<unknown, unknown>
  if (config.fetchPolicy === 'network-only') return null
  if (query.maintenance.classification === 'server-authoritative') return null
  return query.maintenance.compare ?? null
}

function materializedFindSource<TMeta extends Record<string, unknown>>(
  query: LocalQuery<TMeta>,
  ctx: LocalReadContext<TMeta>,
): { service: ServiceState<TMeta>; root: Query<unknown, TMeta, unknown>; compare: Compare } | null {
  const compare = localFindOrder(query)
  const service = ctx.service(query.desc.serviceName)
  if (!compare || !service?.materialized) return null
  if (service.materialized.queryId === query.queryId) return null

  const root = service.queries.get(service.materialized.queryId)
  return root?.state.status === 'success' &&
    root.state.error === null &&
    !ctx.isReconciliationOwed(root.queryId)
    ? { service, root, compare }
    : null
}

/**
 * Answer a find from a complete set of candidate rows: filter, order, and window
 * them as the server would. Null when a row can't be decided locally, which makes
 * the local answer unprovable.
 */
function selectFind<TMeta extends Record<string, unknown>>(
  query: LocalQuery<TMeta>,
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
  // The adapter owns the meta envelope — the store only knows the window numbers.
  return {
    data,
    meta: ctx.findMeta({ total, limit: limit ?? total, skip }),
  }
}

/** Select a deterministically ordered find from a complete local service. */
export function selectMaterializedFind<TMeta extends Record<string, unknown>>(
  query: Query<unknown, TMeta, unknown>,
  ctx: LocalReadContext<TMeta>,
): { data: unknown[]; meta: TMeta } | null {
  const source = materializedFindSource(query, ctx)
  // The root owns exhaustive membership. The entity cache may also contain rows
  // discovered by sibling queries, which must not widen derived local finds.
  return (
    source && selectFind(query, { ...source, ids: source.root.rows.ids }, windowLimit(query), ctx)
  )
}

function seedMaterializedFind<TMeta extends Record<string, unknown>>(
  query: LocalQuery<TMeta>,
  ctx: LocalReadContext<TMeta>,
): CacheSeed<TMeta> | null {
  const source = materializedFindSource(query, ctx)
  if (!source) return null
  const config = query.config as FindQueryConfig<unknown, unknown>
  // What `windowLimit` reports for a query with no served page yet.
  const limit = config.allPages ? undefined : query.maintenance.limit
  const selected = selectFind(query, { ...source, ids: source.root.rows.ids }, limit, ctx)
  return selected && { ...selected, fetchedAt: source.root.fetchedAt }
}

/**
 * The ids a find's filter pins its rows to: `{ id: 3 }` or `{ id: { $in: [...] } }`
 * on the field the entity cache is keyed by. Further filters only narrow that set.
 */
function pinnedIds<TMeta extends Record<string, unknown>>(
  query: LocalQuery<TMeta>,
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
  query: LocalQuery<TMeta>,
  ctx: LocalReadContext<TMeta>,
): CacheSeed<TMeta> | null {
  const compare = localFindOrder(query)
  const service = ctx.service(query.desc.serviceName)
  // Only `.all()` finds: a page cap the server would apply is not knowable locally.
  if (!compare || !service || !(query.config as FindQueryConfig<unknown, unknown>).allPages) {
    return null
  }
  const pinned = pinnedIds(query, ctx)
  if (!pinned) return null
  const { field, ids } = pinned
  // A missing row may not exist at all; only the server can say. Nor can local state
  // answer when the row cached under an id is not the one the filter pins: it holds
  // another spelling of the id (`1` for `'1'`), or is keyed by another field (`id`
  // for `_id`). The server may match a row there that the cache cannot find.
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
  // No ids ask for no rows, which is the whole answer as of now. Otherwise the seed
  // is as old as its oldest row, and unvouched for when any row is.
  let fetchedAt = ids.length === 0 ? ctx.now() : undefined
  for (const id of ids) {
    const rowAt = rowFetchedAt(service, id, ctx)
    if (rowAt === undefined) return { ...selected, fetchedAt: undefined }
    fetchedAt = Math.min(fetchedAt ?? rowAt, rowAt)
  }
  return { ...selected, fetchedAt }
}

export function reapplyMaterializedFind<TMeta extends Record<string, unknown>>(
  service: ServiceState<TMeta>,
  query: Query<unknown, TMeta>,
  ctx: LocalReadContext<TMeta>,
): 'unavailable' | 'unchanged' | 'changed' {
  if (!queryPolicy(query.maintenance).mergeEvents || query.state.status !== 'success') {
    return 'unavailable'
  }
  const local = selectMaterializedFind(query, ctx)
  if (!local) return 'unavailable'
  const previous = query.state.data
  if (
    Array.isArray(previous) &&
    previous.length === local.data.length &&
    previous.every((row, index) => row === local.data[index]) &&
    sameValue(query.state.meta, local.meta)
  ) {
    return 'unchanged'
  }
  commitQuery(service, {
    ...query,
    state: { ...query.state, data: local.data, meta: local.meta },
  })
  return 'changed'
}
