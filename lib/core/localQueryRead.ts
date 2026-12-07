import type { QueryResponse } from '../adapters/adapter.js'
import { queryPolicy } from './queryMaintenance.js'
import { commitQuery } from './queryResults.js'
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

/**
 * Pending optimistic creates are readable before the server acknowledges them.
 * Otherwise, answer a get locally when the service is fully materialized (an `.all()` query
 * succeeded): the entity cache is the complete row set, so a present entity is
 * the answer with no roundtrip — realtime events, the reconnect sweep, and
 * complete-set fetch diffs keep it fresh, the same soundness argument local finds
 * rely on. Conditions (`.get(id).where(...)`) evaluate locally too when they're
 * locally decidable — same matcher, same custom-operator registry as finds.
 *
 * Falls through to the server whenever the local answer would be an *error*: a
 * missing entity or a present entity failing the predicate. Completeness makes a
 * local not-found sound in principle, but those cases are rare, a roundtrip there
 * is cheap, and the server's error carries the adapter's real error shape (which
 * apps match on) rather than a synthesized one. Non-local conditions (`$regex`),
 * `network-only`, and `.server()` reads always go out.
 */
export function tryLocalGet<TMeta extends Record<string, unknown>>(
  query: Query<unknown, TMeta, unknown>,
  ctx: LocalReadContext<TMeta>,
): QueryResponse<unknown, TMeta | undefined> | null {
  const desc = query.desc
  if (desc.method !== 'get') return null
  // Gets with non-local conditions are stored as 'server-authoritative' at
  // materialize time — never answered locally.
  if (query.maintenance.classification !== 'get') return null
  const service = ctx.service(desc.serviceName)
  if (!service) return null
  const idKey = entityKey(desc.resourceId)
  const materializedRoot = service.materialized
    ? service.queries.get(service.materialized.queryId)
    : undefined
  const hasFreshMaterializedMember =
    materializedRoot?.state.status === 'success' &&
    materializedRoot.state.error === null &&
    !ctx.isReconciliationOwed(materializedRoot.queryId) &&
    (service.itemQueryIndex.get(idKey)?.has(materializedRoot.queryId) ?? false)
  if (
    !hasFreshMaterializedMember &&
    (!queryPolicy(query.maintenance).mergeEvents ||
      !ctx.hasOptimisticCreate(desc.serviceName, desc.resourceId))
  ) {
    return null
  }

  const config = query.config as GetQueryConfig<unknown, unknown>
  if (config.server) return null
  if (config.fetchPolicy === 'network-only') return null

  const entity = service.entities.get(idKey)
  if (entity === undefined) return null

  const q = queryOfParams(desc.params)
  if (q && Object.keys(q).length > 0) {
    // classification === 'get' guarantees the conditions are locally evaluable.
    if (query.maintenance.matchesLocal(entity) !== true) return null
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
