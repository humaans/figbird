import { servedPageCap } from '../adapters/queryPage.js'
import { sameValue } from './valueEquality.js'
import type { PageResponse, QueryResponse } from '../adapters/adapter.js'
import { replicaOf } from './entityReplica.js'
import { changesToReplay, overlayProjectionItem } from './fetchRebase.js'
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
import { isWholeRowAllQuery, reportedTotal } from './windowMaintenance.js'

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
}

/** A missing plan means the request raced a change. A membership conflict
 * predating dispatch may persist, so it gets a single verification read. */
export function buildFetchCommit<TMeta>({
  service,
  query,
  result,
  source,
  journalEvents,
  checkingMembership,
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
  journalEvents: readonly ProcessedCacheEvent[]
  checkingMembership: boolean
  pendingMutationEvents: readonly ProcessedProjectionEvent[]
  meta: TMeta
  fetchedAt: number
  /** The replica's stamp of the request. */
  sentAt: number | undefined
  cause?: TraceCause
}): FetchCommitPlan<TMeta> | 'check-membership' | 'stale' | null {
  const policy = queryPolicy(query.maintenance)
  const mode = policy.responseMode
  const queryMutationEvents = mode === 'snapshot' ? [] : pendingMutationEvents
  // Local cache reads already reflect projected pending mutations, so replaying them
  // would double-count off-page optimistic creates/removes in meta.total. Keep
  // queryMutationEvents for deferredMutationLaneKeys so rollbacks still reconcile.
  const overlayReplayEvents = source === 'cache' ? [] : queryMutationEvents

  const { data } = result
  const rows = Array.isArray(data) ? [...data] : data == null ? [] : [data]
  const ownKey = query.desc.method === 'get' ? entityKey(query.desc.resourceId) : undefined
  const replica = replicaOf(service)
  const changes = changesToReplay(
    ownKey === undefined ? journalEvents : journalEvents.filter(event => event.itemId === ownKey),
    rows,
    getId,
    isItemStale,
  )

  // A detail can overtake a change that itself overtook this request.
  // Keep the obligation to refresh, but never replay the superseded change
  // over that detail. Pending edits are reapplied from the current lanes.
  const currentChanges =
    mode === 'entity' && sentAt !== undefined
      ? changes.filter(event => {
          const source = replica.sourceOf(event.itemId)
          return typeof source !== 'object' || source.fetchTick <= sentAt
        })
      : changes
  const events = [...currentChanges, ...overlayReplayEvents]
  // Realtime payloads can lack computed fields. Refresh server-owned
  // results for these events, but only replay writes and verified deletions.
  const applicable =
    mode === 'fetch-owned'
      ? events.filter(event => event.mode !== 'server' || event.source !== 'realtime')
      : events

  const latestEventById = new Map<EntityKey, ProcessedCacheEvent>()
  for (const event of applicable) latestEventById.set(event.itemId, event)
  // Only a server change protects a row from replacement. Pending writes
  // still need the fetched value as the base for a possible rollback.
  const protectedIds = new Set<EntityKey>()
  for (const event of currentChanges) {
    if (event.mode === 'server') protectedIds.add(event.itemId)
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
    Array.isArray(data)
  ) {
    const count = data.length
    observedPageCap =
      servedPageCap(meta, count, query.maintenance.skip) ??
      (observedPageCap !== undefined && count <= observedPageCap ? observedPageCap : undefined)
  }

  // A row the server returned and the query's own filter rejects shows the filter is
  // not one the client can evaluate. Judged on the raw response, before any rebase.
  const serverDecided =
    query.serverDecided || source !== 'server' || !isWholeRowAllQuery(query)
      ? query.serverDecided
      : Array.isArray(data) && data.some(item => query.maintenance.matchesLocal(item) === false)

  // The detail cannot add a member. If it would sort into this answer,
  // give the list one chance to confirm its own omission. The server can
  // intentionally omit a row that passes the local filter.
  const entityList =
    policy.rowSource === 'entities' && query.desc.method === 'find' && !serverDecided
  if (entityList && !checkingMembership && sentAt !== undefined) {
    let returned: Set<EntityKey> | undefined
    const { matches, compare, skip, limit } = query.maintenance
    const complete = !skip && reportedTotal(meta) === rows.length
    for (const key of replica.fetchedSince(sentAt)) {
      returned ??= new Set(
        rows.flatMap(item => {
          const id = getId(item)
          return id === undefined ? [] : [entityKey(id)]
        }),
      )
      if (returned.has(key)) continue
      const item = replica.getSynced(key)
      if (matches(item) !== true) continue
      if (complete || limit === 0 || !rows.length) return 'check-membership'
      // A neighboring page can load at the same time as this one.
      if (compare && skip && compare(item, rows[0]) < 0) continue
      if (compare && compare(item, rows.at(-1)) > 0) continue
      return 'check-membership'
    }
  }

  const entityEvents: QueuedEvent[] = []
  // Replay alone cannot prove every page boundary.
  let needsRefresh = changes.length > 0
  let reorder = false
  if (source === 'server') {
    for (const [index, item] of rows.entries()) {
      const id = getId(item)
      if (id === undefined) continue
      const key = entityKey(id)
      const change = latestEventById.get(key)
      if (mode === 'projection' && change) rows[index] = overlayProjectionItem(item, change)

      const confirmed = replica.getSynced(key)
      if (
        sentAt !== undefined &&
        replica.confirmedSince(key, sentAt) &&
        !sameValue(confirmed, item) &&
        !isItemStale(item, confirmed)
      ) {
        // A server-owned answer stays coherent on its own. Show it while
        // rechecking a changed row, even if reads keep overlapping.
        if (policy.rowSource === 'values') {
          const origin = replica.sourceOf(key)
          if (typeof origin === 'object' && origin.fetchTick > sentAt) needsRefresh = true
          continue
        }
        // An entity answer will show the confirmed row. Even equal timestamps
        // cannot make an incompatible order or filter safe to publish.
        if (query.desc.method === 'find') {
          const { matches, compare } = query.maintenance
          if (matches(confirmed) !== true) return null
          if (compare && compare(item, confirmed) !== 0) {
            // A sort key can change during every read. If every row is here,
            // we can still show a correctly ordered answer while rechecking.
            if (query.desc.page || query.maintenance.skip || reportedTotal(meta) !== rows.length)
              return null
            reorder = true
          }
        }
        rows[index] = confirmed
        if (!isItemStale(confirmed, item)) needsRefresh = true
        continue
      }
      if (query.maintenance.isProjection || protectedIds.has(key)) continue

      // Even before dispatch we may have held a newer revision. Replacing
      // the row alone could contradict the server's order, filter or total.
      if (mode === 'entity' && !change && confirmed && isItemStale(confirmed, item)) {
        const { matches, compare } = query.maintenance
        if (
          entityList &&
          (matches(confirmed) === false || (compare && compare(item, confirmed) !== 0))
        )
          return checkingMembership ? 'stale' : 'check-membership'
        rows[index] = confirmed
        continue
      }
      entityEvents.push({
        mode: 'server',
        source: 'fetch',
        serviceName: query.desc.serviceName,
        type: replica.hasSynced(key) ? 'updated' : 'created',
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
      if (protectedIds.has(key)) continue
      const item = replica.getSynced(key)
      if (item === undefined) continue
      if (sentAt !== undefined && replica.confirmedSince(key, sentAt)) {
        needsRefresh = true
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

  if ((needsRefresh || reorder) && mode !== 'snapshot') recheck.add(query.queryId)

  const rebased = Array.isArray(data)
    ? rows.filter(item => item !== undefined)
    : data == null
      ? data
      : rows[0]
  if (reorder && Array.isArray(rebased)) rebased.sort(query.maintenance.compare)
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
  }
}
