import { servedPageCap } from '../adapters/queryPage.js'
import { sameValue } from './valueEquality.js'
import type { PageResponse, QueryResponse } from '../adapters/adapter.js'
import { replicaOf } from './entityReplica.js'
import { rebaseResponseData, type FetchRebasePlan } from './fetchRebase.js'
import { queryPolicy } from './queryMaintenance.js'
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
import { isWholeRowAllQuery } from './windowMaintenance.js'

export type StoreResponse<TMeta> = (
  | QueryResponse<unknown, TMeta | undefined>
  | PageResponse<unknown[], TMeta>
) & { omissions?: { kind: 'removed' | 'unknown'; ids: ReadonlySet<EntityKey> } }

interface EntityAccess {
  getId: (item: unknown) => ItemId | undefined
  isItemStale: (current: unknown, next: unknown) => boolean
}

export interface FetchCommitPlan<TMeta> {
  query: Omit<Query<unknown, TMeta>, 'rows'> & { fetchedAt: number }
  entityEvents: QueuedEvent[]
  recheck: Set<string>
  replayEvents: readonly ProcessedCacheEvent[]
  deferredMutationLaneKeys: readonly string[]
  /** The response held a row that something confirmed after the request was sent. */
  overlapped: boolean
}

/** Plan without mutating the cache. A null plan requires a fresh response. */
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
}): FetchCommitPlan<TMeta> | null {
  const policy = queryPolicy(query.maintenance)
  const mode = policy.responseMode
  const queryMutationEvents = mode === 'snapshot' ? [] : pendingMutationEvents
  // Local cache reads already reflect projected pending mutations, so replaying them
  // would double-count off-page optimistic creates/removes in meta.total. Keep
  // queryMutationEvents for deferredMutationLaneKeys so rollbacks still reconcile.
  const overlayReplayEvents = source === 'cache' ? [] : queryMutationEvents
  // A server-owned answer may contain computed fields absent from other responses.
  // Only a write or a confirmed deletion can change it before the next fetch.
  const events = [...rebasePlan.events, ...overlayReplayEvents]
  const applicable =
    mode === 'fetch-owned'
      ? events.filter(
          event =>
            event.mode !== 'server' ||
            event.source === 'mutation' ||
            (event.source === 'fetch' && event.type === 'removed'),
        )
      : events
  const latestEventById = new Map<EntityKey, ProcessedCacheEvent>()
  for (const event of applicable) latestEventById.set(event.itemId, event)
  // Only server events journaled during the fetch are newer than its response, so
  // only they keep a fetched row out of confirmed storage. An optimistic write that
  // started meanwhile lives in the overlay and says nothing about the server's row.
  const ignoredItemIds = new Set<EntityKey>()
  for (const event of rebasePlan.events) {
    if (event.mode === 'server') ignoredItemIds.add(event.itemId)
  }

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
    query.serverDecided || source !== 'server' || !isWholeRowAllQuery(query)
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
      // An overlapping confirmation wins unless this response is newer.
      const confirmed = replica.getSynced(entityKey(id))
      if (
        sentAt !== undefined &&
        replica.confirmedSince(entityKey(id), sentAt) &&
        !sameValue(confirmed, item) &&
        !isItemStale(item, confirmed)
      ) {
        if (!isItemStale(confirmed, item)) {
          // Neither version wins. Recheck after publishing the cached row.
          overlapped = true
        } else if (mode === 'entity' && query.desc.method === 'find') {
          // A detail can discover this row while the list is in flight, so
          // there is no journal event to replay. Never publish a known-stale
          // membership, total or order alongside the newer value.
          const { matches, compare } = query.maintenance
          if (matches(confirmed) !== true || (compare && compare(item, confirmed) !== 0))
            return null
        }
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

  // The walk checks exactly the ids it missed. A row confirmed while it was out
  // has better evidence than an omission, even if the row's value didn't change.
  const recheck = new Set<string>()
  if (result.omissions) {
    for (const key of result.omissions.ids) {
      if (ignoredItemIds.has(key)) continue
      const item = replica.getSynced(key)
      if (item === undefined) continue
      if (sentAt !== undefined && replica.confirmedSince(key, sentAt)) {
        overlapped = true
        continue
      }
      if (result.omissions.kind === 'unknown') {
        for (const id of service.itemQueryIndex.get(key) ?? []) {
          const holder = service.queries.get(id)
          if (holder && id !== query.queryId && holder.rows.kind === 'entities') recheck.add(id)
        }
        continue
      }
      entityEvents.push({
        mode: 'server',
        source: 'fetch',
        serviceName: query.desc.serviceName,
        type: 'removed',
        item,
        ...(cause === undefined ? {} : { cause }),
      })
    }
  }

  const pageInfo = 'pageInfo' in result ? result.pageInfo : undefined
  return {
    query: {
      ...query,
      observedPageCap,
      serverDecided,
      hiddenRows: source === 'server' ? undefined : query.hiddenRows,
      fetchedAt,
      membershipSentAt: source === 'server' ? sentAt : query.membershipSentAt,
      state: {
        status: 'success',
        data: rebased,
        meta,
        ...(pageInfo ? { pageInfo } : {}),
        isFetching: false,
        error: null,
      },
    },
    entityEvents,
    recheck,
    replayEvents: mode === 'entity' || mode === 'fetch-owned' ? applicable : [],
    deferredMutationLaneKeys: queryMutationEvents.map(event => event.mutationLaneKey),
    overlapped,
  }
}
