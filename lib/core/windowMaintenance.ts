import { servedLimit } from '../adapters/queryPage.js'
import { maintainWindow, type WindowDecision } from './windowDecision.js'
import { commitQuery } from './queryRows.js'
import { replicaOf } from './entityReplica.js'
/** Apply entity changes and window decisions to queries before publishing effects. */

import { queryPolicy } from './queryMaintenance.js'
import {
  isServerMaintained,
  type ClassificationReason,
  type StoredQueryClass,
} from './queryClassification.js'
import { ItemRemovedError } from './errors.js'
import {
  alreadySees,
  entityKey,
  isFetchedValue,
  type EntityKey,
  type ItemId,
  queryOfParams,
  type ProcessedCacheEvent,
  type ProcessedServerEvent,
  type Query,
  type QueryState,
  type ServiceState,
} from './queryTypes.js'

export function createServiceState<TMeta = Record<string, unknown>>(
  getId: (item: unknown) => ItemId | undefined,
): ServiceState<TMeta> {
  return {
    getId,
    entities: new Map(),
    queries: new Map(),
    itemQueryIndex: new Map(),
  }
}

function itemHasKey(
  item: unknown,
  key: EntityKey,
  getId: (item: unknown) => ItemId | undefined,
): boolean {
  const id = getId(item)
  return id !== undefined && entityKey(id) === key
}

/**
 * An unfiltered allPages find (`.all()`), whose server response is the service's
 * complete row set. `$sort` doesn't affect which rows are fetched, so a sorted one still is.
 */
export function isCompleteSetQuery<TMeta>(query: Query<unknown, TMeta, unknown>): boolean {
  const q = queryOfParams(query.desc.params)
  return (
    query.desc.method === 'find' &&
    !query.maintenance.isProjection &&
    !query.desc.page &&
    'allPages' in query.config &&
    query.config.allPages === true &&
    (!q || Object.keys(q).every(key => key === '$sort'))
  )
}

/** An `.all()` query that would hold every row its filter matches, if the filter is the server's. */
export function isWholeRowAllQuery<TMeta>(query: Query<unknown, TMeta, unknown>): boolean {
  return (
    query.desc.method === 'find' &&
    !query.desc.page &&
    'allPages' in query.config &&
    query.config.allPages === true &&
    query.maintenance.classification === 'local-exact' &&
    !query.maintenance.isProjection &&
    queryPolicy(query.maintenance).mergeEvents &&
    !query.config.matcher
  )
}

/**
 * The page size the query's committed rows were served under, or undefined when
 * nothing bounds them. A requested `$limit` is known up front; the server's default
 * page size is learned from a truncated response and retained across commits.
 */
export function windowLimit<TMeta>(query: Query<unknown, TMeta, unknown>): number | undefined {
  if (query.desc.method !== 'find') return undefined
  // `.all()` drains every page, so no page size bounds its rows.
  if ('allPages' in query.config && query.config.allPages === true) return undefined
  const { limit } = query.maintenance
  if (limit === undefined) return query.observedPageCap
  return query.state.status === 'success' ? servedLimit(query.state.meta, limit) : limit
}

/**
 * How realtime events maintain the query's committed rows. A query with no window
 * filters is classified local-exact, but when the server capped its page the rows
 * are a window like any other: removals must refill it and creates must not grow it.
 */
export function maintenanceClass<TMeta>(query: Query<unknown, TMeta, unknown>): StoredQueryClass {
  const { classification } = query.maintenance
  return classification === 'local-exact' && windowLimit(query) !== undefined
    ? 'server-window'
    : classification
}

/** Effective classification, reasons, and realtime strategy for diagnostics/inspection. */
export function inspectQueryMaintenance<TMeta>(query: Query<unknown, TMeta, unknown>): {
  classification: StoredQueryClass
  classificationReasons: readonly ClassificationReason[]
  realtimeStrategy: 'merge' | 'refetch' | 'manual'
} {
  const classification = maintenanceClass(query)
  const policy = queryPolicy(query.maintenance)
  const classificationReasons: readonly ClassificationReason[] = query.serverDecided
    ? [
        ...policy.classificationReasons,
        { code: 'server-decided', detail: 'the server returned a row the filter rejects' },
      ]
    : query.observedPageCap === undefined
      ? policy.classificationReasons
      : [
          ...policy.classificationReasons,
          {
            code: 'window-filter',
            detail: `observed server page cap: ${query.observedPageCap}`,
          },
        ]
  const realtimeStrategy =
    (classification === 'server-window' || query.serverDecided) &&
    policy.realtimeStrategy === 'merge'
      ? 'refetch'
      : policy.realtimeStrategy
  return { classification, classificationReasons, realtimeStrategy }
}

/** A confirmed value can match several lists. Only the one that actually
 * hid this row can undo the edit without asking the server about membership. */
function rememberHidden<TMeta>(
  query: Query<unknown, TMeta>,
  event: ProcessedCacheEvent,
  index: number,
  gap = false,
): void {
  if (event.mode !== 'optimistic' || !event.hiddenMembers) return
  const key = query.rows.ids[index]
  if (key === undefined) return
  let hidden = event.hiddenMembers.get(query.maintenance)
  if (!hidden || hidden.sentAt !== query.membershipSentAt) {
    hidden = { sentAt: query.membershipSentAt, positions: new Map() }
    event.hiddenMembers.set(query.maintenance, hidden)
  }
  hidden.positions.set(key, gap ? { index, gap: query.rows.data[index] } : { index })
}

function hiddenPositions<TMeta>(query: Query<unknown, TMeta>, event: ProcessedCacheEvent) {
  if (event.mode !== 'optimistic') return undefined
  const hidden = event.hiddenMembers?.get(query.maintenance)
  return hidden?.sentAt === query.membershipSentAt ? hidden?.positions : undefined
}

interface QueryEventContext<TMeta> {
  service: ServiceState<TMeta>
  touch: (queryId: string) => void
  itemAdded: (meta: TMeta) => TMeta
  itemRemoved: (meta: TMeta) => TMeta
}

type QueryEventApplication = 'applied' | 'reconcile' | 'ignored'

function applyVisibleEventEffect<TMeta>(
  context: QueryEventContext<TMeta>,
  queryId: string,
  event: ProcessedCacheEvent,
  effect: 'remove' | 'replace',
): boolean {
  const { service, touch, itemRemoved } = context
  const query = service.queries.get(queryId)
  if (!query) return false

  const { itemId } = event
  if (query.desc.method === 'get' && entityKey(query.desc.resourceId) !== itemId) {
    return false
  }

  const hasItem = service.itemQueryIndex.get(itemId)?.has(queryId) ?? false
  if (effect === 'remove') {
    if (!hasItem || query.state.status !== 'success') return false
    // A projected page can hide an ID, but only its next server answer
    // can establish a new total and page boundary.
    const projectedPage =
      query.maintenance.isProjection &&
      query.desc.method === 'find' &&
      (query.desc.page !== undefined || query.maintenance.limit !== undefined)
    const nextState: QueryState<unknown, TMeta> =
      query.desc.method === 'get'
        ? {
            status: 'error',
            data: null,
            meta: itemRemoved(query.state.meta),
            isFetching: false,
            error: new ItemRemovedError(query.desc.resourceId),
          }
        : {
            ...query.state,
            meta: projectedPage ? query.state.meta : itemRemoved(query.state.meta),
            data: query.rows.data.filter(item => !itemHasKey(item, itemId, service.getId)),
          }
    commitQuery(service, {
      ...query,
      hiddenRows: projectedPage ? (query.hiddenRows ?? 0) + 1 : query.hiddenRows,
      state: nextState,
    })
    touch(queryId)
    return true
  }

  const item = service.entities.get(itemId) ?? event.item
  if (query.desc.method === 'get') {
    commitQuery(service, {
      ...query,
      state:
        query.state.status === 'success'
          ? { ...query.state, data: item }
          : {
              status: 'success',
              data: item,
              meta: query.state.meta,
              isFetching: query.state.isFetching,
              error: null,
            },
    })
    touch(queryId)
    return true
  }

  if (!hasItem || query.state.status !== 'success') return false
  const data = query.rows.data.map(current =>
    itemHasKey(current, itemId, service.getId) ? item : current,
  )
  if (maintenanceClass(query) === 'local-exact') {
    sortQueryRows(data, query)
  }
  commitQuery(service, {
    ...query,
    state: { ...query.state, data },
  })
  touch(queryId)
  return true
}

/**
 * Apply only the value-level effect of an already-processed event to one query.
 * Cursor-prefix maintenance uses this after separately proving whether page
 * membership and ordering are unchanged.
 */
export function applyVisibleEventToQuery<TMeta>(
  context: QueryEventContext<TMeta>,
  queryId: string,
  event: ProcessedCacheEvent,
): boolean {
  return applyVisibleEventEffect(
    context,
    queryId,
    event,
    event.type === 'removed' ? 'remove' : 'replace',
  )
}

export function reportedTotal(meta: unknown): number | undefined {
  if (!meta || typeof meta !== 'object' || !('total' in meta)) return undefined
  return typeof meta.total === 'number' && meta.total >= 0 ? meta.total : undefined
}

function sortQueryRows<TMeta>(rows: unknown[], query: Query<unknown, TMeta, unknown>): unknown[] {
  return query.maintenance.compare ? rows.sort(query.maintenance.compare) : rows
}

type QueryDecision =
  | { type: 'ignore' }
  | { type: 'replace' | 'remove' }
  | { type: 'reconcile'; interim?: 'replace' | 'hide' }
  | (Extract<WindowDecision, { type: 'update' }> & { fillGap?: boolean })

/** What can establish whether a window counted this row before the change? */
function windowHistory(
  event: ProcessedCacheEvent,
  filterKeys: readonly string[] | null,
  sentAt = 0,
) {
  if (event.type === 'removed') {
    // A verified omission carries an old cached copy.
    if (event.mode === 'server' && event.source === 'fetch') return { previousItem: null }
    // Removal notifications can include metadata but omit the fields we filter on.
    // Only use the payload when it can answer this particular filter. It can also
    // hold an edit whose own event is skipped once this removal has seen it.
    const { item } = event
    const skipsEdits = event.mode === 'server' && event.transactionId !== undefined
    if (item != null && !skipsEdits && filterKeys?.every(key => Object.hasOwn(item, key)))
      return { previousItem: item }
  }
  const { previousItem, previousSource } = event
  return {
    previousItem,
    previousUnconfirmed:
      previousSource === 'stale' ||
      (filterKeys?.length !== 0 &&
        typeof previousSource === 'object' &&
        previousSource.fetchTick > sentAt),
  }
}

/** Both the list and the change say where they stand, so a refetch settles their order exactly. */
function isOrderedChange<TMeta>(
  query: Query<unknown, TMeta>,
  event: ProcessedServerEvent,
): boolean {
  return (
    query.desc.method === 'find' && query.sees !== undefined && event.transactionId !== undefined
  )
}

/** Show the new value of a row on screen, and leave membership and order to the server. */
function refetchDecision<TMeta>(
  query: Query<unknown, TMeta>,
  { type, item, previousItem, previousSource }: ProcessedServerEvent,
  hasItem: boolean,
): QueryDecision {
  if (hasItem) return { type: 'reconcile', interim: type === 'removed' ? 'hide' : 'replace' }
  const { classification, matches } = query.maintenance
  const outsideBefore =
    previousSource === 'live' && previousItem != null && matches(previousItem) === false
  return classification !== 'server-authoritative' && outsideBefore && matches(item) === false
    ? { type: 'ignore' }
    : { type: 'reconcile' }
}

/** Decide against the old snapshot. Only a query's own answer or a live change
 * can introduce a member. A sibling fetch can change a row already on screen. */
function decideQueryChange<TMeta>(
  query: Query<unknown, TMeta>,
  event: ProcessedCacheEvent,
  hasItem: boolean,
  service: ServiceState<TMeta>,
): QueryDecision {
  const { type, item, previousItem, itemId } = event
  if (query.desc.method === 'get' && entityKey(query.desc.resourceId) !== itemId)
    return { type: 'ignore' }
  if (isFetchedValue(event) && (!hasItem || query.rows.kind === 'values')) return { type: 'ignore' }
  const classification = maintenanceClass(query)
  if (event.mode === 'local') {
    // DevTools edits have no server follow-up. They may update a visible
    // entity, but only a proven filter change can add it to a complete list.
    if (query.rows.kind === 'values') return { type: 'ignore' }
    if (query.desc.method === 'get' || query.serverDecided || isServerMaintained(classification))
      return hasItem ? { type: 'replace' } : { type: 'ignore' }
    if (!hasItem && query.maintenance.matches(previousItem) !== false) return { type: 'ignore' }
  }
  if (event.mode === 'server' && isOrderedChange(query, event))
    return refetchDecision(query, event, hasItem)
  const position = !hasItem ? hiddenPositions(query, event)?.get(event.itemId) : undefined
  if (
    !hasItem &&
    !position &&
    event.mode === 'optimistic' &&
    replicaOf(service).hasPrivateBase(itemId)
  )
    return { type: 'reconcile' }
  const unprovenJoin = () =>
    position === undefined &&
    event.mode === 'optimistic' &&
    event.confirmedItem !== undefined &&
    query.maintenance.matches(event.confirmedItem) === true

  if (isServerMaintained(classification)) {
    if (classification !== 'server-window' || query.desc.method !== 'find')
      return { type: 'reconcile' }
    if (query.state.status !== 'success' || !Array.isArray(query.state.data))
      return { type: 'ignore' }
    // A pending write left a hole in a full page. Undo it in place only
    // when the row still sorts there. The scheduled refill still runs.
    if (position?.gap !== undefined && query.hiddenRows && type !== 'removed') {
      const { compare, matches } = query.maintenance
      if (matches(item) === true && (!compare || compare(position.gap, item) === 0)) {
        const data = query.rows.data.slice()
        data.splice(position.index, 0, item)
        return { type: 'update', data: sortQueryRows(data, query), metaOp: 'added', fillGap: true }
      }
      return { type: 'reconcile' }
    }
    // A previously matching row missing from its expected position is
    // evidence against the cached history, not proof of a fresh arrival.
    const { matches, compare, skip } = query.maintenance
    const limit = windowLimit(query)
    if (
      event.mode === 'server' &&
      !hasItem &&
      type !== 'created' &&
      type !== 'removed' &&
      !skip &&
      previousItem != null &&
      matches(previousItem) === true &&
      matches(item) === true &&
      (limit === undefined ||
        query.rows.data.length < limit ||
        (compare && query.rows.data.length && compare(previousItem, query.rows.data.at(-1)) < 0))
    )
      return { type: 'reconcile' }
    const { filterKeys } = queryPolicy(query.maintenance)
    const result = maintainWindow(
      {
        rows: query.rows.data,
        skip: query.maintenance.skip,
        limit: windowLimit(query),
        hasFilter: filterKeys?.length !== 0,
        hidden: query.hiddenRows ?? 0,
        total: reportedTotal(query.state.meta),
      },
      {
        type,
        item,
        ...windowHistory(event, filterKeys, query.membershipSentAt),
        itemId,
        hasItem,
      },
      {
        matches: query.maintenance.matches,
        compare: query.maintenance.compare,
        keyOf: row => {
          const id = service.getId(row)
          return id === undefined ? undefined : entityKey(id)
        },
      },
    )
    if (result.type === 'refetch') {
      if (result.replaceVisible) return { type: 'reconcile', interim: 'replace' }
      if (
        hasItem &&
        event.mode === 'optimistic' &&
        (type === 'removed' || query.maintenance.matches(item) === false)
      ) {
        return { type: 'reconcile', interim: 'hide' }
      }
      return { type: 'reconcile' }
    }
    if (
      event.membershipOnly &&
      (type === 'created' || (result.type === 'update' && result.metaOp !== null))
    ) {
      return { type: 'reconcile' }
    }
    if (result.type === 'update' && result.metaOp === 'added' && unprovenJoin())
      return { type: 'reconcile' }
    return result.type === 'noop' ? { type: 'ignore' } : result
  }

  const matches =
    type !== 'removed' && (query.serverDecided ? 'unknown' : query.maintenance.matches(item))
  if (matches === 'unknown')
    return hasItem ? { type: 'reconcile', interim: 'replace' } : { type: 'reconcile' }
  if (hasItem) return { type: matches ? 'replace' : 'remove' }
  if (matches && query.desc.method === 'find' && query.state.status === 'success') {
    // A record the server omitted cannot enter just because an optimistic
    // edit ended or an already matching record was patched again.
    if (
      (unprovenJoin() && !isCompleteSetQuery(query)) ||
      (event.mode === 'server' &&
        type !== 'created' &&
        previousItem != null &&
        query.maintenance.matches(previousItem) === true)
    )
      return { type: 'reconcile' }
    const rows = query.rows.data.slice()
    rows.splice(position?.index ?? rows.length, 0, item)
    return {
      type: 'update',
      data: sortQueryRows(rows, query),
      metaOp: 'added',
    }
  }
  if (matches && type === 'created' && query.desc.method === 'get') return { type: 'replace' }
  return { type: 'ignore' }
}

/** Live changes and journal replay commit through the same decision boundary. */
function applyMergeEventToQuery<TMeta>(
  context: QueryEventContext<TMeta>,
  query: Query<unknown, TMeta>,
  event: ProcessedCacheEvent,
): QueryEventApplication {
  const { service, touch, itemAdded, itemRemoved } = context
  const { queryId } = query
  const hasItem = service.itemQueryIndex.get(event.itemId)?.has(queryId) ?? false
  const decision = decideQueryChange(query, event, hasItem, service)
  if (
    event.mode === 'optimistic' &&
    (decision.type === 'remove' || (decision.type === 'update' && decision.metaOp === 'removed'))
  )
    rememberHidden(query, event, query.rows.ids.indexOf(event.itemId))
  switch (decision.type) {
    case 'ignore':
      return 'ignored'
    case 'remove':
    case 'replace':
      return applyVisibleEventEffect(context, queryId, event, decision.type) ? 'applied' : 'ignored'
    case 'reconcile':
      if (decision.interim === 'replace')
        applyVisibleEventEffect(context, queryId, event, 'replace')
      if (
        decision.interim === 'hide' &&
        applyVisibleEventEffect(context, queryId, event, 'remove')
      ) {
        rememberHidden(query, event, query.rows.ids.indexOf(event.itemId), true)
        const hidden = service.queries.get(queryId)!
        commitQuery(service, { ...hidden, hiddenRows: (hidden.hiddenRows ?? 0) + 1 })
      }
      return 'reconcile'
    case 'update': {
      if (query.state.status !== 'success') return 'ignored'
      const { metaOp, data } = decision
      const meta =
        metaOp === 'added'
          ? itemAdded(query.state.meta)
          : metaOp === 'removed'
            ? itemRemoved(query.state.meta)
            : query.state.meta
      commitQuery(service, {
        ...query,
        hiddenRows: decision.fillGap ? query.hiddenRows! - 1 : query.hiddenRows,
        state: { ...query.state, meta, data },
      })
      touch(queryId)
      // Independent edits may have shifted the remembered index. Restore
      // immediately, then ask the server to establish the unsorted order.
      if (
        metaOp === 'added' &&
        !query.maintenance.compare &&
        hiddenPositions(query, event)?.has(event.itemId)
      )
        return 'reconcile'
      return 'applied'
    }
  }
}

export function updateQueriesFromEvent<TMeta>(
  context: QueryEventContext<TMeta>,
  event: ProcessedCacheEvent,
  plan?: {
    excludeQueryId: string | undefined
    refetch: boolean
    record: (queryId: string, effect: 'merged' | 'reconcile') => void
  },
): void {
  for (const [queryId, query] of context.service.queries) {
    if (queryId === plan?.excludeQueryId || alreadySees(query, event)) continue
    const policy = queryPolicy(query.maintenance)
    if (policy.refetchEvents && plan?.refetch) plan.record(queryId, 'reconcile')
    if (!policy.mergeEvents) continue
    const result = applyMergeEventToQuery(context, query, event)
    if (result !== 'ignored') plan?.record(queryId, result === 'applied' ? 'merged' : 'reconcile')
  }
}

/**
 * Related edits can move a parent only if they changed the filter's answer.
 * A cache hit alone says nothing about membership in this server result.
 */
export function applyRelatedChange<TMeta>(
  { service, touch, itemAdded, itemRemoved }: QueryEventContext<TMeta>,
  queryId: string,
  event: ProcessedCacheEvent,
): QueryEventApplication {
  const query = service.queries.get(queryId)
  if (!query || !queryPolicy(query.maintenance).mergeEvents) return 'ignored'
  if (query.serverDecided || isServerMaintained(maintenanceClass(query))) return 'reconcile'
  if (query.desc.method !== 'find' || query.state.status !== 'success') return 'ignored'

  const { matches } = query.maintenance
  const singleRow = (value: unknown) =>
    new Map([[event.serviceName, new Map([[event.itemId, value]])]])
  const previous =
    (event.mode === 'optimistic' && event.beforeBatch) || singleRow(event.previousItem)
  const confirmed =
    event.mode === 'optimistic' && event.confirmedItem !== undefined
      ? singleRow(event.confirmedItem)
      : undefined
  let undecided = false
  function crossesFilter(item: unknown, member: boolean): boolean {
    const after = matches(item)
    if (after === 'unknown') {
      undecided = true
      return false
    }
    if (after === member) return false
    const before = matches(item, previous)
    if (before === 'unknown') undecided = true
    return before === member
  }

  // Keep the server order for retained rows. The same parent may enter again
  // on rollback, even when no other query is displaying it.
  let meta = query.state.meta
  const data = query.rows.data.filter((item, index) => {
    if (!crossesFilter(item, true)) return true
    rememberHidden(query, event, index)
    meta = itemRemoved(meta)
    return false
  })
  const returning: { index: number; item: unknown }[] = []
  let changed = data.length !== query.rows.data.length
  const hidden = hiddenPositions(query, event)
  // An acknowledged draft is private to existing readers. Only the list
  // that actually hid it may restore it, using the current projection.
  if (hidden) {
    const replica = replicaOf(service)
    for (const [key, { index }] of hidden) {
      if (service.itemQueryIndex.get(key)?.has(queryId)) continue
      const item = replica.getProjected(key)
      if (item === undefined || !crossesFilter(item, false)) continue
      returning.push({ index, item })
      meta = itemAdded(meta)
      changed = true
    }
  }
  for (const [key, item] of service.entities) {
    if (
      hidden?.has(key) ||
      service.itemQueryIndex.get(key)?.has(queryId) ||
      !crossesFilter(item, false)
    )
      continue
    if (confirmed && matches(item, confirmed) === true) {
      undecided = true
      continue
    }
    data.push(item)
    meta = itemAdded(meta)
    changed = true
  }
  if (changed) {
    // Restore from left to right so each original index counts the rows
    // before it, regardless of the order the cache learned their IDs.
    for (const { index, item } of returning.sort((a, b) => a.index - b.index))
      data.splice(index, 0, item)
    sortQueryRows(data, query)
    commitQuery(service, { ...query, state: { ...query.state, data, meta } })
    touch(queryId)
  }
  if (undecided) return 'reconcile'
  return changed ? 'applied' : 'ignored'
}

/** Replay in-flight events over one fetched query without changing disabled snapshots. */
export function replayFetchedQueryFromEvents<TMeta>(
  context: QueryEventContext<TMeta>,
  queryId: string,
  events: readonly ProcessedCacheEvent[],
): void {
  const { service } = context
  for (const event of events) {
    const query = service.queries.get(queryId)
    if (!query || queryPolicy(query.maintenance).responseMode === 'snapshot') return

    const { mergeEvents, replayVisibleEvents } = queryPolicy(query.maintenance)
    const shouldReplayVisible = replayVisibleEvents || isServerMaintained(maintenanceClass(query))
    if (mergeEvents) {
      const result = applyMergeEventToQuery(context, query, event)
      if (result === 'applied' || !shouldReplayVisible) continue
    }
    applyVisibleEventToQuery(context, queryId, event)
  }
}
