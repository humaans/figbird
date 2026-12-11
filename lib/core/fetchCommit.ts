import { servedPageCap } from '../adapters/queryPage.js'
import { sameValue } from './valueEquality.js'
import type { PageResponse, QueryResponse } from '../adapters/adapter.js'
import { replicaOf } from './entityReplica.js'
import { rebaseResponseData, type FetchRebasePlan } from './fetchRebase.js'
import { queryPolicy } from './queryMaintenance.js'
import { commitQuery } from './queryRows.js'
import {
  entityKey,
  type EntityKey,
  type ItemId,
  type ProcessedCacheEvent,
  type ProcessedProjectionEvent,
  type Query,
  type QueuedEvent,
  type ServiceState,
  type TraceCause,
} from './queryTypes.js'
import {
  isWholeRowAllQuery,
  applyEventsToService,
  canMaterializeService,
  diffCompleteSet,
  isCompleteSetQuery,
} from './windowMaintenance.js'

export type StoreResponse<TMeta> =
  | QueryResponse<unknown, TMeta | undefined>
  | PageResponse<unknown[], TMeta>

interface CompleteSetCommit {
  previousEntities: Map<EntityKey, unknown>
  nextItemIds: Set<EntityKey>
  ignoredItemIds: ReadonlySet<EntityKey>
}

interface EntityAccess {
  getId: (item: unknown) => ItemId | undefined
  isItemStale: (current: unknown, next: unknown) => boolean
}

export interface FetchCommitPlan<TMeta> {
  query: Omit<Query<unknown, TMeta>, 'rows'> & { fetchedAt: number }
  entityEvents: QueuedEvent[]
  completeSet: CompleteSetCommit | null
  materialize: boolean
  replayEvents: readonly ProcessedCacheEvent[]
  deferredMutationLaneKeys: readonly string[]
  /** The response held a row that something confirmed after the request was sent. */
  overlapped: boolean
}

/** Plan against the confirmed lane bases and current overlays without mutating the cache. */
export function buildFetchCommit<TMeta>({
  service,
  query,
  result,
  source,
  rebasePlan,
  pendingMutationEvents,
  getId,
  isItemStale,
  meta,
  fetchedAt,
  sentAt,
  cause,
}: EntityAccess & {
  service: ServiceState<TMeta>
  query: Query<unknown, TMeta>
  result: StoreResponse<TMeta>
  source: 'cache' | 'server'
  rebasePlan: FetchRebasePlan
  pendingMutationEvents: readonly ProcessedProjectionEvent[]
  meta: TMeta
  fetchedAt: number
  /** The replica's stamp of the request. */
  sentAt: number | undefined
  cause?: TraceCause
}): FetchCommitPlan<TMeta> {
  const policy = queryPolicy(query.maintenance)
  const mode = policy.responseMode
  const queryMutationEvents = mode === 'snapshot' ? [] : pendingMutationEvents
  // Local cache reads already reflect projected pending mutations, so replaying them
  // would double-count off-page optimistic creates/removes in meta.total. Keep
  // queryMutationEvents for deferredMutationLaneKeys so rollbacks still reconcile.
  const overlayReplayEvents = source === 'cache' ? [] : queryMutationEvents
  const latestEventById = new Map(rebasePlan.latestEventById)
  for (const event of overlayReplayEvents) latestEventById.set(event.itemId, event)
  // Only server events journaled during the fetch are newer than its response, so
  // only they keep a fetched row out of confirmed storage. An optimistic write that
  // started meanwhile lives in the overlay and says nothing about the server's row.
  const latestServerEventById = new Map<EntityKey, ProcessedCacheEvent>()
  for (const event of rebasePlan.events) {
    if (event.mode === 'server') latestServerEventById.set(event.itemId, event)
  }
  const ignoredItemIds = new Set(latestServerEventById.keys())

  // Observe the raw server page before concurrent events rebase its membership.
  // A later complete page can confirm the old bound is too small, but contains
  // no evidence of truncation on its own.
  let observedPageCap = query.observedPageCap
  if (
    source === 'server' &&
    query.desc.method === 'find' &&
    !query.desc.page &&
    !('allPages' in query.config && query.config.allPages) &&
    query.maintenance.limit === undefined &&
    Array.isArray(result.data)
  ) {
    const count = result.data.length
    observedPageCap =
      servedPageCap(meta, count, query.maintenance.skip) ??
      (observedPageCap !== undefined && count <= observedPageCap ? observedPageCap : undefined)
  }

  // A row the server returned and the query's own filter rejects shows the filter is
  // not one the client can evaluate. Judged on the raw response, before any rebase.
  const serverDecided =
    source !== 'server' || !isWholeRowAllQuery(query)
      ? query.serverDecided
      : Array.isArray(result.data) &&
        result.data.some(item => query.maintenance.matchesLocal(item) === false)

  const rebased = rebaseResponseData({
    data: result.data,
    mode,
    latestEventById,
    entities: service.entities,
    getId,
    isItemStale,
    canKeepCurrentItem: item =>
      !(
        query.desc.method === 'find' &&
        policy.rebaseMembership &&
        observedPageCap === undefined &&
        query.maintenance.matches(item) === false
      ),
  })
  const entityEvents: QueuedEvent[] = []
  // Confirmed server rows write directly to the replica's confirmed rows (projections never
  // replace complete canonical entities). For non-snapshot responses, raw server
  // items are confirmed so pending changes can rebase cleanly
  // over fresh server values without being contaminated by optimistic fields.
  const replica = replicaOf(service)
  const rawServerItems = Array.isArray(result.data)
    ? result.data
    : result.data == null
      ? []
      : [result.data]
  let overlapped = false
  if (source === 'server' && !query.maintenance.isProjection) {
    for (const item of rawServerItems) {
      const id = getId(item)
      if (id === undefined || ignoredItemIds.has(entityKey(id))) continue
      // Another response or an event confirmed this row after the request was sent,
      // so it is at least as recent as ours. Ours replaces it only when a version
      // proves it newer. Otherwise the confirmed copy stays and the query asks again.
      const confirmed = replica.getSynced(entityKey(id))
      if (
        sentAt !== undefined &&
        replica.confirmedSince(entityKey(id), sentAt) &&
        !sameValue(confirmed, item) &&
        !isItemStale(confirmed, item) &&
        !isItemStale(item, confirmed)
      ) {
        overlapped = true
        continue
      }
      entityEvents.push({
        mode: 'server',
        source: 'fetch',
        serviceName: query.desc.serviceName,
        type: replica.hasSynced(entityKey(id)) ? 'updated' : 'created',
        item,
        ...(sentAt === undefined ? {} : { sentAt }),
        ...(cause === undefined ? {} : { cause }),
      })
    }
  }

  let completeSet: CompleteSetCommit | null = null
  if (source === 'server' && isCompleteSetQuery(query)) {
    const previousEntities = new Map<EntityKey, unknown>()
    for (const itemId of new Set([...query.rows.ids, ...replica.overlay.keys()])) {
      const entity = replica.getSynced(itemId)
      if (entity !== undefined) previousEntities.set(itemId, entity)
    }
    const nextItemIds = new Set<EntityKey>()
    for (const item of rawServerItems) {
      const id = getId(item)
      if (id !== undefined) nextItemIds.add(entityKey(id))
    }
    // A stale complete response cannot delete a newly created server row or resurrect a server removal.
    for (const [itemId, event] of latestServerEventById) {
      if (event.type === 'removed') nextItemIds.delete(itemId)
      else nextItemIds.add(itemId)
    }
    completeSet = { previousEntities, nextItemIds, ignoredItemIds }
  }

  const events = [...rebasePlan.events, ...overlayReplayEvents]
  const replayEvents =
    mode === 'entity'
      ? events
      : mode === 'fetch-owned'
        ? events.filter(event => event.mode !== 'server' || event.source !== 'realtime')
        : []
  const pageInfo = 'pageInfo' in result ? result.pageInfo : undefined
  return {
    query: {
      ...query,
      observedPageCap,
      serverDecided,
      fetchedAt,
      state: {
        status: 'success',
        data: rebased.data,
        meta,
        ...(pageInfo ? { pageInfo } : {}),
        isFetching: false,
        error: null,
      },
    },
    entityEvents,
    completeSet,
    materialize: completeSet !== null && canMaterializeService(query),
    replayEvents,
    deferredMutationLaneKeys: queryMutationEvents.map(event => event.mutationLaneKey),
    overlapped,
  }
}

/** Apply entities and query membership before the store publishes any effects. */
export function applyFetchCommit<TMeta>(
  service: ServiceState<TMeta>,
  plan: FetchCommitPlan<TMeta>,
  access: EntityAccess,
): ProcessedCacheEvent[] {
  const { query, completeSet } = plan
  const processedEvents: ProcessedCacheEvent[] = []
  applyEventsToService({
    service,
    serviceName: query.desc.serviceName,
    events: plan.entityEvents,
    ...access,
    processedEvents,
  })
  if (plan.materialize) {
    service.materialized = { queryId: query.queryId, fetchedAt: query.fetchedAt }
  }
  commitQuery(service, query)
  // Complete-set diffs establish membership; ordinary fetches only establish row values.
  return completeSet
    ? diffCompleteSet({ service, serviceName: query.desc.serviceName, ...completeSet })
    : processedEvents
}
