import { servedLimit, servedPageCap } from '../adapters/queryPage.js'
import { sameValue } from './valueEquality.js'
import type { PageResponse, QueryResponse } from '../adapters/adapter.js'
import { replicaOf } from './entityReplica.js'
import { changesToReplay, confirmedRemovals, MAX_FETCH_JOURNAL_EVENTS } from './fetchRebase.js'
import { queryPolicy } from './queryMaintenance.js'
import {
  alreadySees,
  entityKey,
  queryOfParams,
  type EntityKey,
  isFetchedValue,
  type ItemId,
  type ProcessedCacheEvent,
  type ProcessedProjectionEvent,
  type Query,
  type QueuedEvent,
  type ServiceState,
  type TraceCause,
} from './queryTypes.js'
import { isWholeRowAllQuery, reportedTotal, windowLimit } from './windowMaintenance.js'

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

// Only a page of the same ordered result can explain a disjoint set of
// new IDs. A limit on a different filter is still an independent lookup.
function pageCriteria<TMeta>(query: Query<unknown, TMeta>) {
  const { $sort, ...filters } = queryOfParams(query.desc.params) ?? {}
  delete filters.$limit
  delete filters.$skip
  return { filters, order: $sort && typeof $sort === 'object' ? Object.entries($sort) : undefined }
}

/**
 * While a list loads, remember only IDs whose omission could contradict a
 * sibling read. A detail or related lookup can change a count or shift a
 * later page without appearing on it. Neighboring pages normally discover
 * disjoint rows, so check their position before asking for another read.
 * Values stay in the replica. Many reads of one ID still cost one entry.
 */
export class OverlappingReads {
  readonly #ids = new Map<EntityKey, 'position' | 'membership'>()
  readonly recheck = new Set<string>()
  readonly #pages = new Set<string>()

  observe<TMeta>(
    query: Query<unknown, TMeta>,
    source: Query<unknown, TMeta>,
    events: readonly ProcessedCacheEvent[],
  ): void {
    const fromPage =
      source.desc.method === 'find' &&
      (source.desc.page !== undefined ||
        source.maintenance.skip > 0 ||
        windowLimit(source) !== undefined) &&
      source.config.matcher === query.config.matcher &&
      sameValue(pageCriteria(source), pageCriteria(query))
    // Even an empty page can contradict another page's total. A cursor
    // has no absolute position to compare with an offset.
    if (
      fromPage &&
      source.desc.method === 'find' &&
      !source.desc.page &&
      query.desc.method === 'find' &&
      !query.desc.page &&
      source.rows.kind === 'entities' &&
      this.#pages.size <= MAX_FETCH_JOURNAL_EVENTS
    )
      this.#pages.add(source.queryId)
    for (const event of events) {
      if (isFetchedValue(event)) this.#observeRow(query, event, fromPage)
    }
  }

  #observeRow<TMeta>(
    query: Query<unknown, TMeta>,
    event: ProcessedCacheEvent,
    fromPage: boolean,
  ): void {
    if (this.#ids.size > MAX_FETCH_JOURNAL_EVENTS) return
    const { matches, compare } = query.maintenance
    const { item, previousItem, itemId } = event
    if (previousItem == null) {
      if (!fromPage) this.#ids.set(itemId, 'membership')
      else if (!this.#ids.has(itemId) && matches(item) === true) this.#ids.set(itemId, 'position')
      return
    }
    const before = matches(previousItem)
    const after = matches(item)
    if (before !== after || (after === true && compare && compare(previousItem, item) !== 0))
      this.#ids.set(itemId, 'membership')
  }

  conflicts<TMeta>(
    query: Query<unknown, TMeta>,
    service: ServiceState<TMeta>,
    rows: unknown[],
    meta: TMeta,
    sentAt: number,
  ): boolean {
    if (!this.#ids.size && !this.#pages.size) return false
    if (this.#ids.size > MAX_FETCH_JOURNAL_EVENTS || this.#pages.size > MAX_FETCH_JOURNAL_EVENTS)
      return true
    const { matches, compare, skip } = query.maintenance
    const total = reportedTotal(meta)
    const complete = !skip && total === rows.length
    const limit = servedLimit(meta, query.maintenance.limit)
    const atEnd =
      total !== undefined ? skip + rows.length >= total : limit !== undefined && rows.length < limit
    const returned = new Map<EntityKey, number>()
    for (const [i, item] of rows.entries()) {
      const id = service.getId(item)
      if (id !== undefined) returned.set(entityKey(id), skip + i)
    }
    for (const id of this.#pages) {
      const page = service.queries.get(id)
      if (page?.state.status !== 'success') continue
      const otherTotal = reportedTotal(page.state.meta)
      const differs =
        (total !== undefined && otherTotal !== undefined && total !== otherTotal) ||
        (compare &&
          page.rows.ids.some((key, i) => {
            const index = page.maintenance.skip + i
            const here = returned.get(key)
            return here !== undefined ? here !== index : index >= skip && index < skip + rows.length
          }))
      if (!differs) continue
      // The first completion may itself be the older read. Retrying only
      // the incoming request would leave that page permanently out of date.
      if (page.membershipSentAt !== undefined && page.membershipSentAt < sentAt)
        this.recheck.add(id)
      else return true
    }
    for (const [key, reason] of this.#ids) {
      if (returned.has(key)) continue
      if (reason === 'position' && !rows.length && total !== undefined && skip >= total) continue
      if (!complete && reason === 'membership') return true
      const item = replicaOf(service).getSynced(key)
      if (!item || matches(item) !== true) continue
      if (complete || !rows.length || !compare) return true
      if (skip && compare(item, rows[0]) < 0) continue
      if (atEnd || compare(item, rows.at(-1)) <= 0) return true
    }
    return false
  }
}

/** A missing plan means the request raced a change. A membership conflict
 * predating dispatch may persist, so it gets a single verification read. */
export function buildFetchCommit<TMeta>({
  service,
  query,
  result,
  source,
  journalEvents,
  verifyingStaleRead,
  overlappingReads,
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
  verifyingStaleRead: boolean
  overlappingReads: OverlappingReads | undefined
  pendingMutationEvents: readonly ProcessedProjectionEvent[]
  meta: TMeta
  fetchedAt: number
  /** The replica's stamp of the request. */
  sentAt: number | undefined
  cause?: TraceCause
}): FetchCommitPlan<TMeta> | 'verify-stale-read' | 'stale' | null {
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
    journalEvents.filter(
      event => (ownKey === undefined || event.itemId === ownKey) && !alreadySees(result, event),
    ),
    rows,
    getId,
    isItemStale,
  )
  // A server-owned row has private fields but shares identity. Replay only
  // confirmed removals. A get or an unidentifiable list needs a new answer.
  const projectionRemovals =
    mode === 'projection' && changes.length ? confirmedRemovals(changes) : []
  if (
    projectionRemovals.length &&
    rows.length &&
    (ownKey !== undefined || rows.some(row => getId(row) === undefined))
  )
    return null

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

  const changedIds = new Set(applicable.map(event => event.itemId))
  // A pending batch has no lane to replay its intent. Once a write succeeds,
  // a read sent earlier cannot discard its value by omitting the row.
  if (source === 'server' && mode === 'entity') {
    for (const key of query.rows.ids) {
      if (sentAt !== undefined && replica.hasPrivateBase(key, sentAt)) return null
      const creation = replica.bases.get(key)?.creation
      if (creation && !changedIds.has(key)) {
        applicable.push(creation)
        changedIds.add(key)
      }
    }
  }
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

  const entityList =
    policy.rowSource === 'entities' && query.desc.method === 'find' && !serverDecided
  if (
    entityList &&
    sentAt !== undefined &&
    overlappingReads?.conflicts(query, service, rows, meta, sentAt)
  )
    return null

  const entityEvents: QueuedEvent[] = []
  // Replay alone cannot prove every page boundary.
  let needsRefresh = changes.length > 0
  let reorder = false
  if (source === 'server') {
    for (const [index, item] of rows.entries()) {
      const id = getId(item)
      if (id === undefined) continue
      const key = entityKey(id)
      // A sibling may not have displayed the accepted change itself.
      // A snapshot may keep its own older answer without publishing it.
      if (sentAt !== undefined && replica.hasPrivateBase(key, sentAt)) {
        if (mode === 'entity') return null
        continue
      }
      if (mode === 'entity' && replica.predatesAcceptedWrite(key, item, isItemStale))
        return verifyingStaleRead ? 'stale' : 'verify-stale-read'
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
        if (query.desc.method === 'find' && !serverDecided) {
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
      if (mode === 'entity' && !changedIds.has(key) && confirmed && isItemStale(confirmed, item)) {
        const { matches, compare } = query.maintenance
        if (
          // An older answer cannot verify an accepted edit. Substituting
          // the previous confirmation would roll it back for this reader.
          replica.hasPrivateBase(key) ||
          (entityList &&
            (matches(confirmed) === false || (compare && compare(item, confirmed) !== 0)))
        )
          return verifyingStaleRead ? 'stale' : 'verify-stale-read'
        rows[index] = confirmed
        continue
      }
      entityEvents.push({
        mode: 'server',
        source: 'fetch',
        serviceName: query.desc.serviceName,
        type: replica.hasSynced(key) ? 'updated' : 'created',
        fetchQueryId: query.queryId,
        item,
        ...(sentAt === undefined ? {} : { sentAt }),
        sees: result.sees,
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
      const accepted = replica.accepted(key)
      if (!accepted) continue
      if (sentAt !== undefined && accepted.at > sentAt) {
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
        item: accepted.item,
        ...(cause === undefined ? {} : { cause }),
      })
    }
  }

  if ((needsRefresh || reorder) && policy.realtimeStrategy !== 'manual') recheck.add(query.queryId)

  const rebased = Array.isArray(data) ? rows : data == null ? data : rows[0]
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
      sees: source === 'server' ? result.sees : query.sees,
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
    replayEvents: mode === 'entity' || mode === 'fetch-owned' ? applicable : projectionRemovals,
    deferredMutationLaneKeys: queryMutationEvents.map(event => event.mutationLaneKey),
  }
}
