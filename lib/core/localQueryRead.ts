import type { QueryResponse } from '../adapters/adapter.js'
import { isItemRemovedError } from './errors.js'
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
import { isLocallyMaintainedAllQuery, windowLimit } from './windowMaintenance.js'

export interface LocalReadContext<TMeta extends Record<string, unknown>> {
  service(serviceName: string): ServiceState<TMeta> | undefined
  /** The `syncSeq` the query's fetch in flight read when it started, if one is in flight. */
  inFlightSyncedAt(queryId: string): number | undefined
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

/** A read answered from local state, and the `syncSeq` it is known current as of. */
export interface LocalAnswer<TMeta> {
  response: QueryResponse<unknown, TMeta | undefined>
  syncedAt: number | undefined
  /** The list the answer was read from, for a find. */
  sourceId?: string
}

/**
 * How a reconcile can be answered: from a list now, from a list whose fetch in flight
 * will make it current, or only by the server.
 */
export type ReconcilePlan<TMeta> =
  | { kind: 'local'; answer: LocalAnswer<TMeta> }
  | { kind: 'wait'; sourceId: string }
  /** A get already showing that its row is gone, which the materialized root confirms. */
  | { kind: 'removed' }
  | { kind: 'network' }

/** How a query starts when local state already holds its answer. */
export interface CacheSeed<TMeta> {
  data: unknown
  /** Absent for gets, which carry no meta. */
  meta?: TMeta
  /** When the seeded rows were last fetched; undefined when no settled query vouches for them. */
  fetchedAt: number | undefined
  /** The `syncSeq` the rows are current as of, when a trusted list answered them. */
  syncedAt?: number | undefined
  sourceId?: string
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
 * - A find that narrows a complete query (an unfiltered `.all()`, or a filtered one
 *   whose filter the find adds conditions to) starts from the local answer its fetch
 *   would be given anyway.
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
    return cached && { data: cached.entity, fetchedAt: rowFetchedAt(cached.service, cached.id) }
  }
  return seedMaterializedFind(query, ctx) ?? seedPinnedFind(query, ctx)
}

/** When a settled query last fetched this row, or undefined when none vouches for it. */
function rowFetchedAt<TMeta extends Record<string, unknown>>(
  service: ServiceState<TMeta>,
  id: ItemId,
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
      !isSynced(owner, service)
    ) {
      continue
    }
    if (fetchedAt === undefined || owner.fetchedAt > fetchedAt) fetchedAt = owner.fetchedAt
  }
  return fetchedAt
}

/**
 * Answer a read without a roundtrip when local state is authoritative for it: a get
 * of a row a trusted list holds, or a find whose filter narrows a trusted list's (see
 * `isTrustedList`). Pending optimistic creates are readable before the server
 * acknowledges them.
 */
export function readLocal<TMeta extends Record<string, unknown>>(
  query: Query<unknown, TMeta, unknown>,
  ctx: LocalReadContext<TMeta>,
  sources?: readonly Query<unknown, TMeta, unknown>[],
): LocalAnswer<TMeta> | null {
  if (query.desc.method === 'get') return readLocalGet(query, ctx)
  const source = materializedFindSource(query, ctx, sources)
  if (!source) return null
  const selected = selectFind(
    query,
    { ...source, ids: source.root.rows.ids },
    windowLimit(query),
    ctx,
  )
  return (
    selected && {
      response: selected,
      syncedAt: source.root.syncedAt,
      sourceId: source.root.queryId,
    }
  )
}

function readLocalGet<TMeta extends Record<string, unknown>>(
  query: Query<unknown, TMeta, unknown>,
  ctx: LocalReadContext<TMeta>,
): LocalAnswer<TMeta> | null {
  const cached = cachedGetRow(query, ctx)
  if (!cached) return null
  const { service, id, entity } = cached
  const response = { data: entity } as QueryResponse<unknown, TMeta | undefined>
  let syncedAt: number | undefined
  for (const ownerId of service.itemQueryIndex.get(entityKey(id)) ?? []) {
    const owner = service.queries.get(ownerId)
    if (!owner || !isTrustedList(owner, service)) continue
    syncedAt = Math.max(syncedAt ?? -Infinity, owner.syncedAt!)
  }
  if (syncedAt !== undefined) return { response, syncedAt }
  if (
    queryPolicy(query.maintenance).mergeEvents &&
    ctx.hasOptimisticCreate(query.desc.serviceName, id)
  ) {
    return { response, syncedAt: undefined }
  }
  return null
}

/**
 * How a reconcile of `query` can be settled. A list whose request now out was sent
 * after every moment its rows may have gone stale will vouch when the answer lands,
 * so the read waits for it rather than asking the server too.
 */
export function planReconcile<TMeta extends Record<string, unknown>>(
  query: Query<unknown, TMeta, unknown>,
  ctx: LocalReadContext<TMeta>,
): ReconcilePlan<TMeta> {
  const answer = readLocal(query, ctx)
  if (answer) return { kind: 'local', answer }
  if (query.desc.method === 'get' && isItemRemovedError(query.state.error)) {
    const service = ctx.service(query.desc.serviceName)
    const root = service?.materialized && service.queries.get(service.materialized.queryId)
    if (
      root &&
      isTrustedList(root, service!) &&
      !service!.entities.has(entityKey(query.desc.resourceId))
    ) {
      return { kind: 'removed' }
    }
  }
  const source = landingSource(query, ctx)
  return source ? { kind: 'wait', sourceId: source.queryId } : { kind: 'network' }
}

/**
 * A list whose request now out was sent after every moment its rows may have gone
 * stale, and that will vouch for `query` when its answer lands.
 */
function landingSource<TMeta extends Record<string, unknown>>(
  query: LocalQuery<TMeta>,
  ctx: LocalReadContext<TMeta>,
): Query<unknown, TMeta, unknown> | null {
  const service = ctx.service(query.desc.serviceName)
  if (!service) return null
  const lands = (list: Query<unknown, TMeta, unknown>): boolean => {
    const startedAt = ctx.inFlightSyncedAt(list.queryId)
    return (
      startedAt !== undefined &&
      list.queryId !== query.queryId &&
      isLocallyMaintainedAllQuery(list) &&
      !list.config.skip &&
      // A list on its first load is not waited for: reads mounted with it load too.
      list.state.status === 'success' &&
      startedAt >= requiredSync(list, service)
    )
  }
  if (query.desc.method === 'get') {
    const cached = cachedGetRow(query, ctx)
    for (const ownerId of cached ? (service.itemQueryIndex.get(entityKey(cached.id)) ?? []) : []) {
      const owner = service.queries.get(ownerId)
      if (owner && lands(owner)) return owner
    }
    return null
  }
  if (!localFindOrder(query)) return null
  for (const list of service.queries.values()) {
    if (lands(list) && narrows(service, query, list)) return list
  }
  return null
}

/**
 * Write a local answer as the query's rows, which are then current as of the list
 * they were read from. A list read from a trusted list is complete for its own
 * filter, so it can vouch in turn.
 */
export function commitLocalAnswer<TMeta extends Record<string, unknown>>(
  service: ServiceState<TMeta>,
  query: Query<unknown, TMeta, unknown>,
  answer: LocalAnswer<TMeta>,
): 'changed' | 'unchanged' {
  const { data, meta } = answer.response as { data: unknown; meta?: TMeta }
  const previous = query.state.data
  const same =
    query.state.status === 'success' &&
    (Array.isArray(previous) && Array.isArray(data)
      ? previous.length === data.length && previous.every((row, index) => row === data[index])
      : previous === data) &&
    (meta === undefined || sameValue(query.state.meta, meta))
  service.requiredAt?.delete(query.queryId)
  if (answer.sourceId !== undefined) {
    ;(service.derivedFrom ??= new Map()).set(query.queryId, answer.sourceId)
  }
  // Read from a list that vouches now, so current as of now: an older request of
  // this query still out must not replace it.
  const syncedAt = answer.syncedAt === undefined ? undefined : (service.syncSeq ?? 0)
  if (same && query.syncedAt === syncedAt) return 'unchanged'
  commitQuery(service, {
    ...query,
    syncedAt,
    state: same
      ? query.state
      : {
          status: 'success',
          data,
          meta: meta ?? query.state.meta,
          isFetching: query.state.isFetching,
          error: null,
        },
  })
  return same ? 'unchanged' : 'changed'
}

export function hasMaterializedFindSource<TMeta extends Record<string, unknown>>(
  query: Query<unknown, TMeta, unknown>,
  ctx: LocalReadContext<TMeta>,
  sources?: readonly Query<unknown, TMeta, unknown>[],
): boolean {
  return materializedFindSource(query, ctx, sources) !== null
}

/**
 * The one test of whether a query's rows may answer other reads. A list vouches when
 * it holds every row its filter matches and realtime keeps it so, and its rows are
 * current as of every moment since which the service or the list itself may have
 * missed changes (see `ServiceState.syncSeq`).
 */
function isTrustedList<TMeta extends Record<string, unknown>>(
  query: Query<unknown, TMeta, unknown>,
  service: ServiceState<TMeta>,
): boolean {
  return (
    isLocallyMaintainedAllQuery(query) &&
    !query.config.skip &&
    query.state.status === 'success' &&
    query.state.error === null &&
    isSynced(query, service)
  )
}

/** Whether a query's rows are current as of every moment they may have gone stale. */
function isSynced<TMeta extends Record<string, unknown>>(
  query: Query<unknown, TMeta, unknown>,
  service: ServiceState<TMeta>,
): boolean {
  return query.syncedAt !== undefined && query.syncedAt >= requiredSync(query, service)
}

/** The `syncSeq` a query's rows must be current as of to vouch for other reads. */
function requiredSync<TMeta extends Record<string, unknown>>(
  query: Query<unknown, TMeta, unknown>,
  service: ServiceState<TMeta>,
): number {
  return Math.max(service.trustedFrom ?? 0, service.requiredAt?.get(query.queryId) ?? 0)
}

/**
 * The trusted lists local finds derive from: every trusted list that no other covers.
 * Derived finds recompute from these on each event, so a source must be maintained
 * by events itself rather than derived from another source. Of two lists with the
 * same filter, the one with the lower id is the source.
 */
export function localFindSources<TMeta extends Record<string, unknown>>(
  service: ServiceState<TMeta>,
): Query<unknown, TMeta, unknown>[] {
  const trusted: Query<unknown, TMeta, unknown>[] = []
  for (const query of service.queries.values()) {
    if (isTrustedList(query, service)) trusted.push(query)
  }
  return uncovered(service, trusted)
}

/** The lists no other list among them covers; of two with the same filter, the lower id. */
function uncovered<TMeta extends Record<string, unknown>>(
  service: ServiceState<TMeta>,
  lists: Query<unknown, TMeta, unknown>[],
): Query<unknown, TMeta, unknown>[] {
  return lists.filter(
    query =>
      !lists.some(
        other =>
          other !== query &&
          narrows(service, query, other) &&
          !(narrows(service, other, query) && query.queryId < other.queryId),
      ),
  )
}

/**
 * Whether every row `query` can match is a row `source` matches: the same params,
 * and `query`'s filter keeps each condition of `source`'s, or narrows it to a subset
 * of its values, and may add more. Order is not a condition. The materialized root
 * holds the whole service, so it covers every find.
 */
function narrows<TMeta extends Record<string, unknown>>(
  service: ServiceState<TMeta>,
  query: LocalQuery<TMeta>,
  source: LocalQuery<TMeta>,
): boolean {
  if (service.materialized?.queryId === source.queryId) return true
  // A query's params never change, so neither does whether one filter narrows another.
  let known = narrowsCache.get(query.desc)
  if (!known) narrowsCache.set(query.desc, (known = new WeakMap()))
  let result = known.get(source.desc)
  if (result === undefined) known.set(source.desc, (result = filterNarrows(query, source)))
  return result
}

const narrowsCache = new WeakMap<object, WeakMap<object, boolean>>()

function filterNarrows<TMeta extends Record<string, unknown>>(
  query: LocalQuery<TMeta>,
  source: LocalQuery<TMeta>,
): boolean {
  const { query: sourceFilter, ...sourceParams } = paramsOf(source)
  const { query: filter, ...params } = paramsOf(query)
  if (!sameValue(params, sourceParams)) return false
  return Object.entries(sourceFilter ?? {}).every(([key, value]) => {
    if (key === '$sort') return true
    if (filter === undefined || !Object.hasOwn(filter, key)) return false
    // Only a field condition's values are known to Figbird; an operator such as
    // `$or` or an app's custom one must match exactly.
    return key.startsWith('$') ? sameValue(filter[key], value) : implies(filter[key], value)
  })
}

/**
 * Whether a field condition admits only values another admits: the same condition,
 * or values that are all among the other's. `v` means `{ $in: [v] }`.
 */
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

/** The values a condition admits, when it is a plain value or a bare `$in` list. */
function allowedValues(condition: unknown): readonly unknown[] | undefined {
  // SQL's `IN (NULL, ...)` never matches a null, while `= NULL` becomes `IS NULL`: a
  // null is only ever the same condition, never a subset.
  if (condition === null) return undefined
  if (typeof condition !== 'object') return [condition]
  const keys = Object.keys(condition)
  const values = (condition as { $in?: unknown }).$in
  return keys.length === 1 && keys[0] === '$in' && Array.isArray(values) && !values.includes(null)
    ? values
    : undefined
}

function paramsOf(query: LocalQuery<Record<string, unknown>>): {
  query?: Record<string, unknown>
  [key: string]: unknown
} {
  const params = query.desc.params
  if (params === null || typeof params !== 'object') return {}
  const rest: Record<string, unknown> = { ...params }
  delete rest.query
  const filter = queryOfParams(params)
  return filter ? { ...rest, query: filter } : rest
}

/**
 * The comparator of a find local state may answer: unpaged and matched locally. A
 * window needs the server's order to know which rows it holds, so a windowed find
 * must be ordered. An unordered `.all()` holds the same rows in any order, so it
 * keeps the order of the rows it is read from.
 */
function localFindOrder<TMeta extends Record<string, unknown>>(
  query: LocalQuery<TMeta>,
): Compare | null {
  if (query.desc.method !== 'find' || query.desc.page) return null
  const config = query.config as FindQueryConfig<unknown, unknown>
  if (config.fetchPolicy === 'network-only') return null
  if (query.maintenance.classification === 'server-authoritative') return null
  if (query.maintenance.compare) return query.maintenance.compare
  return config.allPages ? keepOrder : null
}

/**
 * An unordered `.all()` keeps the order it already shows, so its rows do not jump when
 * the list it is read from changes; rows it did not show follow in that list's order.
 */
function keepShownOrder<TMeta extends Record<string, unknown>>(
  query: LocalQuery<TMeta>,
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

/** A comparator that leaves rows in place: `Array.prototype.sort` is stable. */
function keepOrder(): number {
  return 0
}

/**
 * The complete query a find can be answered from: one whose filter the find's
 * filter narrows. The materialized root covers every find on its service.
 */
function materializedFindSource<TMeta extends Record<string, unknown>>(
  query: LocalQuery<TMeta>,
  ctx: LocalReadContext<TMeta>,
  sources?: readonly Query<unknown, TMeta, unknown>[],
): { service: ServiceState<TMeta>; root: Query<unknown, TMeta, unknown>; compare: Compare } | null {
  const compare = localFindOrder(query)
  const service = ctx.service(query.desc.serviceName)
  if (!compare || !service) return null
  // Narrowing is transitive, so a list covering one of the query's candidates is
  // itself a candidate: the sources among the candidates are the ones it can use.
  const candidates =
    sources ??
    uncovered(
      service,
      [...service.queries.values()].filter(
        list =>
          list.queryId !== query.queryId &&
          narrows(service, query, list) &&
          isTrustedList(list, service),
      ),
    )
  const source = candidates.find(
    candidate =>
      candidate.queryId !== query.queryId &&
      narrows(service, query, candidate) &&
      // Rows read from `query` itself can't vouch for it.
      service.derivedFrom?.get(candidate.queryId) !== query.queryId,
  )
  // A list of sources may be held across commits, which replace query objects; the
  // rows to read are the live query's.
  const root = source && service.queries.get(source.queryId)
  return root ? { service, root, compare } : null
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
  if (source.compare === keepOrder) keepShownOrder(query, source.service, rows)
  const total = rows.length
  const data = rows.slice(skip, limit !== undefined ? skip + limit : undefined)
  // The adapter owns the meta envelope — the store only knows the window numbers.
  return {
    data,
    meta: ctx.findMeta({ total, limit: limit ?? total, skip }),
  }
}

function seedMaterializedFind<TMeta extends Record<string, unknown>>(
  query: LocalQuery<TMeta>,
  ctx: LocalReadContext<TMeta>,
): CacheSeed<TMeta> | null {
  const config = query.config as FindQueryConfig<unknown, unknown>
  // What `windowLimit` reports for a query with no served page yet.
  const limit = config.allPages ? undefined : query.maintenance.limit
  const source = materializedFindSource(query, ctx)
  if (source) {
    const selected = selectFind(query, { ...source, ids: source.root.rows.ids }, limit, ctx)
    return (
      selected && {
        ...selected,
        fetchedAt: source.root.fetchedAt,
        syncedAt: source.root.syncedAt,
        sourceId: source.root.queryId,
      }
    )
  }
  // A list refetching after it may have gone stale: start from its rows, as one
  // revalidating would, but unvouched, so the read waits for the list to land.
  const landing = landingSource(query, ctx)
  const compare = localFindOrder(query)
  const service = ctx.service(query.desc.serviceName)
  if (!landing || !compare || !service) return null
  const selected = selectFind(query, { service, ids: landing.rows.ids, compare }, limit, ctx)
  return selected && { ...selected, fetchedAt: undefined }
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
    const rowAt = rowFetchedAt(service, id)
    if (rowAt === undefined) return { ...selected, fetchedAt: undefined }
    fetchedAt = Math.min(fetchedAt ?? rowAt, rowAt)
  }
  return { ...selected, fetchedAt }
}

/** Recompute a find from the list it narrows, when one vouches for it. */
export function reapplyMaterializedFind<TMeta extends Record<string, unknown>>(
  service: ServiceState<TMeta>,
  query: Query<unknown, TMeta>,
  ctx: LocalReadContext<TMeta>,
  sources?: readonly Query<unknown, TMeta, unknown>[],
): 'unavailable' | 'unchanged' | 'changed' {
  if (!queryPolicy(query.maintenance).mergeEvents || query.state.status !== 'success') {
    return 'unavailable'
  }
  const answer = query.desc.method === 'find' ? readLocal(query, ctx, sources) : null
  return answer ? commitLocalAnswer(service, query, answer) : 'unavailable'
}
