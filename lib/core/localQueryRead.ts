import type { QueryResponse } from '../adapters/adapter.js'
import { queryPolicy } from './queryMaintenance.js'
import { commitQuery } from './queryRows.js'
import {
  entityKey,
  queryOfParams,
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
  findMeta(window: { total: number; limit: number; skip: number }): TMeta
}

type GetQuery<TMeta extends Record<string, unknown>> = Pick<
  Query<unknown, TMeta, unknown>,
  'desc' | 'config' | 'maintenance'
>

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
  query: GetQuery<TMeta>,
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
 * A get that reads from the entity cache starts from its row when another query
 * already loaded it: finds and gets return the same full objects, so a row a list
 * fetched is the row the get would fetch. No loading state, no Suspense fallback.
 *
 * `fetchedAt` is when a query last fetched this row, so the get is exactly as fresh
 * as the query that loaded it and `staleTime` decides, as for any warm query,
 * whether to revalidate in the background. A row no settled query vouches for has no
 * `fetchedAt`: it is shown and revalidated.
 */
export function seedGetFromCache<TMeta extends Record<string, unknown>>(
  query: GetQuery<TMeta>,
  ctx: LocalReadContext<TMeta>,
): { data: unknown; fetchedAt: number | undefined } | null {
  if (query.config.skip || queryPolicy(query.maintenance).rowSource !== 'entities') return null
  const cached = cachedGetRow(query, ctx)
  if (!cached) return null
  const { service, id, entity } = cached

  let fetchedAt: number | undefined
  for (const queryId of service.itemQueryIndex.get(entityKey(id)) ?? []) {
    const owner = service.queries.get(queryId)
    if (
      owner?.fetchedAt === undefined ||
      owner.state.status !== 'success' ||
      owner.state.error !== null ||
      // A projection lists the row without ever writing its entity.
      owner.maintenance.isProjection ||
      ctx.isReconciliationOwed(queryId)
    ) {
      continue
    }
    if (fetchedAt === undefined || owner.fetchedAt > fetchedAt) fetchedAt = owner.fetchedAt
  }
  return { data: entity, fetchedAt }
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

function materializedFindSource<TMeta extends Record<string, unknown>>(
  query: Query<unknown, TMeta, unknown>,
  ctx: LocalReadContext<TMeta>,
): {
  service: ServiceState<TMeta>
  root: Query<unknown, TMeta, unknown>
  compare: NonNullable<Query<unknown, TMeta, unknown>['maintenance']['compare']>
} | null {
  if (query.desc.method !== 'find' || query.desc.page) return null
  const service = ctx.service(query.desc.serviceName)
  if (!service?.materialized) return null
  if (service.materialized.queryId === query.queryId) return null

  const config = query.config as FindQueryConfig<unknown, unknown>
  if (config.fetchPolicy === 'network-only') return null
  if (query.maintenance.classification === 'server-authoritative') return null
  const compare = query.maintenance.compare
  if (!compare) return null

  const root = service.queries.get(service.materialized.queryId)
  return root?.state.status === 'success' &&
    root.state.error === null &&
    !ctx.isReconciliationOwed(root.queryId)
    ? { service, root, compare }
    : null
}

/** Select a deterministically ordered find from a complete local service. */
export function selectMaterializedFind<TMeta extends Record<string, unknown>>(
  query: Query<unknown, TMeta, unknown>,
  ctx: LocalReadContext<TMeta>,
): { data: unknown[]; meta: TMeta } | null {
  const source = materializedFindSource(query, ctx)
  if (!source) return null
  const { service, root, compare } = source
  const config = query.config as FindQueryConfig<unknown, unknown>

  const { matchesLocal, skip: windowSkip } = query.maintenance
  const limit = windowLimit(query)
  const skip = config.allPages ? 0 : windowSkip
  const rows: unknown[] = []
  // The root owns exhaustive membership. The entity cache may also contain rows
  // discovered by sibling queries, which must not widen derived local finds.
  for (const id of root.rows.ids) {
    const entity = service.entities.get(id)
    if (entity === undefined) continue
    const match = matchesLocal(entity)
    // A row local state can't decide makes the local answer unprovable.
    if (match === 'unknown') return null
    if (match) rows.push(entity)
  }
  rows.sort(compare)
  const total = rows.length
  const data = rows.slice(skip, limit !== undefined ? skip + limit : undefined)
  // The adapter owns the meta envelope — the store only knows the window numbers.
  return {
    data,
    meta: ctx.findMeta({ total, limit: limit ?? total, skip }),
  }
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
