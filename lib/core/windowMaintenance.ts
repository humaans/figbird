import { servedLimit } from '../adapters/queryPage.js'
import { maintainWindow, type WindowDecision } from './windowDecision.js'
import { commitQuery } from './queryRows.js'
/** Apply entity changes and window decisions to queries before publishing effects. */

import { queryPolicy } from './queryMaintenance.js'
import {
  SERVER_WINDOW_QUERY_FILTERS,
  isServerMaintained,
  type ClassificationReason,
  type StoredQueryClass,
} from './queryClassification.js'
import { ItemRemovedError } from './errors.js'
import {
  entityKey,
  type EntityKey,
  type ItemId,
  queryOfParams,
  type ProcessedCacheEvent,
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

export function groupEventsByService<TEvent extends { serviceName: string }>(
  events: readonly TEvent[],
): Record<string, TEvent[]> {
  const eventsByService: Record<string, TEvent[]> = {}
  for (const event of events) {
    if (!eventsByService[event.serviceName]) {
      eventsByService[event.serviceName] = []
    }
    eventsByService[event.serviceName]!.push(event)
  }
  return eventsByService
}

/**
 * Whether a pending write is adding a row to a list on no new evidence: the confirmed
 * copy under the write already matches, and the list did not hold the row. Either the
 * server left the row out and the cached copy is out of date, or the write itself had
 * taken the row out and is now being undone. The client can't tell which, so the list
 * shows the row and asks the server.
 */
function isUnprovenJoin(event: ProcessedCacheEvent, matches: (item: unknown) => unknown): boolean {
  return (
    event.mode === 'optimistic' &&
    event.confirmedItem !== undefined &&
    matches(event.confirmedItem) === true
  )
}

interface QueryEventContext<TMeta> {
  service: ServiceState<TMeta>
  touch: (queryId: string) => void
  getId: (item: unknown) => ItemId | undefined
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
  const { service, touch, getId, itemRemoved } = context
  const query = service.queries.get(queryId)
  if (!query) return false

  const { itemId } = event
  if (query.desc.method === 'get' && entityKey(query.desc.resourceId) !== itemId) {
    return false
  }

  const hasItem = service.itemQueryIndex.get(itemId)?.has(queryId) ?? false
  if (effect === 'remove') {
    if (!hasItem || query.state.status !== 'success') return false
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
            meta: itemRemoved(query.state.meta),
            data: query.rows.data.filter(item => !itemHasKey(item, itemId, getId)),
          }
    commitQuery(service, { ...query, state: nextState })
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
  const data = query.rows.data.map(current => (itemHasKey(current, itemId, getId) ? item : current))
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
export function applyVisibleEventToQuery<TMeta>({
  service,
  queryId,
  event,
  touch,
  getId,
  itemRemoved,
}: {
  service: ServiceState<TMeta>
  queryId: string
  event: ProcessedCacheEvent
  touch: (queryId: string) => void
  getId: (item: unknown) => ItemId | undefined
  itemRemoved: (meta: TMeta) => TMeta
}): boolean {
  return applyVisibleEventEffect(
    {
      service,
      touch,
      getId,
      itemAdded: meta => meta,
      itemRemoved,
    },
    queryId,
    event,
    event.type === 'removed' ? 'remove' : 'replace',
  )
}

function reportedTotal(meta: unknown): number | undefined {
  if (!meta || typeof meta !== 'object' || !('total' in meta)) return undefined
  return typeof meta.total === 'number' && meta.total >= 0 ? meta.total : undefined
}

function windowHasFilter<TMeta>(query: Query<unknown, TMeta, unknown>): boolean {
  if ('matcher' in query.config && query.config.matcher !== undefined) return true
  const q = queryOfParams(query.desc.params)
  return q !== undefined && Object.keys(q).some(key => !SERVER_WINDOW_QUERY_FILTERS.has(key))
}

function sortQueryRows<TMeta>(rows: unknown[], query: Query<unknown, TMeta, unknown>): unknown[] {
  return query.maintenance.compare ? rows.sort(query.maintenance.compare) : rows
}

type QueryDecision =
  | { type: 'ignore' }
  | { type: 'replace' | 'remove' }
  | { type: 'reconcile'; interim?: 'replace' | 'hide' }
  | Extract<WindowDecision, { type: 'update' }>

/** Decide against the old snapshot. Only a query's own answer or a live change
 * can introduce a member. A sibling fetch can change a row already on screen. */
function decideQueryChange<TMeta>(
  query: Query<unknown, TMeta>,
  event: ProcessedCacheEvent,
  hasItem: boolean,
  getId: QueryEventContext<TMeta>['getId'],
): QueryDecision {
  const { type, item, previousItem, itemId } = event
  if (query.desc.method === 'get' && entityKey(query.desc.resourceId) !== itemId)
    return { type: 'ignore' }
  if (event.mode === 'server' && event.source === 'fetch') {
    if (!hasItem || query.maintenance.isProjection) return { type: 'ignore' }
    if (query.rows.kind === 'values')
      return type === 'removed' ? { type: 'remove' } : { type: 'ignore' }
  }
  const classification = maintenanceClass(query)
  if (isServerMaintained(classification)) {
    if (classification !== 'server-window' || query.desc.method !== 'find')
      return { type: 'reconcile' }
    if (query.state.status !== 'success' || !Array.isArray(query.state.data))
      return { type: 'ignore' }
    const hasFilter = windowHasFilter(query)
    const { previousSource } = event
    const result = maintainWindow(
      {
        rows: query.rows.data,
        skip: query.maintenance.skip,
        limit: windowLimit(query),
        hasFilter,
        hidden: query.hiddenRows ?? 0,
        total: reportedTotal(query.state.meta),
      },
      {
        type,
        item,
        previousItem,
        previousUnconfirmed:
          previousSource === 'stale' ||
          (hasFilter &&
            typeof previousSource === 'object' &&
            previousSource.fetchTick > (query.membershipSentAt ?? 0)),
        itemId,
        hasItem,
      },
      {
        matches: query.maintenance.matches,
        compare: query.maintenance.compare,
        keyOf: row => {
          const id = getId(row)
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
    return result.type === 'noop' ? { type: 'ignore' } : result
  }

  const matches =
    type !== 'removed' && (query.serverDecided ? 'unknown' : query.maintenance.matches(item))
  if (matches === 'unknown')
    return hasItem ? { type: 'reconcile', interim: 'replace' } : { type: 'reconcile' }
  if (hasItem) return { type: matches ? 'replace' : 'remove' }
  if (matches && query.desc.method === 'find' && query.state.status === 'success') {
    return {
      type: 'update',
      data: sortQueryRows(query.rows.data.concat(item), query),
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
  const { service, touch, getId, itemAdded, itemRemoved } = context
  const { queryId } = query
  const hasItem = service.itemQueryIndex.get(event.itemId)?.has(queryId) ?? false
  const decision = decideQueryChange(query, event, hasItem, getId)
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
      commitQuery(service, { ...query, state: { ...query.state, meta, data } })
      touch(queryId)
      return metaOp === 'added' && isUnprovenJoin(event, query.maintenance.matches)
        ? 'reconcile'
        : 'applied'
    }
  }
}

export function updateQueriesFromEvent<TMeta>(
  context: QueryEventContext<TMeta>,
  event: ProcessedCacheEvent,
  excludeQueryId: string | undefined,
  record: (queryId: string, effect: 'merged' | 'reconcile') => void,
): void {
  for (const [queryId, query] of context.service.queries) {
    if (queryId === excludeQueryId || !queryPolicy(query.maintenance).mergeEvents) continue
    const result = applyMergeEventToQuery(context, query, event)
    if (result !== 'ignored') record(queryId, result === 'applied' ? 'merged' : 'reconcile')
  }
}

export type QueryReapplyResult = 'applied' | 'reconcile' | 'ignored'

/** Rebuild one locally decidable find from the entity cache. */
export function reapplyQueryFromEntities<TMeta>({
  service,
  queryId,
  touch,
  getId,
  itemAdded,
  itemRemoved,
}: {
  service: ServiceState<TMeta>
  queryId: string
  touch: (queryId: string) => void
  getId: (item: unknown) => ItemId | undefined
  itemAdded: (meta: TMeta) => TMeta
  itemRemoved: (meta: TMeta) => TMeta
}): QueryReapplyResult {
  const query = service.queries.get(queryId)
  if (!query || !queryPolicy(query.maintenance).mergeEvents) return 'ignored'
  if (query.serverDecided || isServerMaintained(maintenanceClass(query))) return 'reconcile'
  if (query.desc.method !== 'find' || query.state.status !== 'success') return 'ignored'
  if (!Array.isArray(query.state.data)) return 'ignored'

  const previousRows = query.rows.data
  const previousKeys = new Set<EntityKey>()
  for (const item of previousRows) {
    const itemId = getId(item)
    if (itemId === undefined) continue
    previousKeys.add(entityKey(itemId))
  }

  // Rows local state can't decide keep their current membership, and the query
  // reconciles with the server once the rebuild is committed.
  let undecided = false
  const candidates = new Map<EntityKey, { id: EntityKey; item: unknown }>()
  for (const [storedId, item] of service.entities) {
    const incomingId = getId(item)
    if (incomingId === undefined) continue
    const match = query.maintenance.matches(item)
    if (match === 'unknown') undecided = true
    if (match === true || (match === 'unknown' && previousKeys.has(storedId))) {
      candidates.set(storedId, { id: storedId, item })
    }
  }

  const retainedKeys = new Set<EntityKey>()
  const nextRows: unknown[] = []
  for (const item of previousRows) {
    const itemId = getId(item)
    if (itemId === undefined) continue
    const key = entityKey(itemId)
    const candidate = candidates.get(key)
    if (!candidate) continue
    retainedKeys.add(key)
    nextRows.push(candidate.item)
  }
  for (const [key, candidate] of candidates) {
    if (!retainedKeys.has(key)) nextRows.push(candidate.item)
  }

  if (query.maintenance.compare) nextRows.sort(query.maintenance.compare)

  const nextKeys = new Set(candidates.keys())
  const added = [...nextKeys].filter(key => !previousKeys.has(key))
  const removed = [...previousKeys].filter(key => !nextKeys.has(key))
  const dataChanged =
    previousRows.length !== nextRows.length ||
    previousRows.some((item, index) => item !== nextRows[index])
  if (!dataChanged && added.length === 0 && removed.length === 0) {
    return undecided ? 'reconcile' : 'ignored'
  }

  let meta = query.state.meta
  for (let index = 0; index < added.length; index += 1) meta = itemAdded(meta)
  for (let index = 0; index < removed.length; index += 1) meta = itemRemoved(meta)
  commitQuery(service, {
    ...query,
    state: { ...query.state, data: nextRows, meta },
  })
  touch(queryId)
  return undecided ? 'reconcile' : 'applied'
}

/** Replay in-flight events over one fetched query without changing disabled snapshots. */
export function replayFetchedQueryFromEvents<TMeta>({
  service,
  queryId,
  events,
  touch,
  getId,
  itemAdded,
  itemRemoved,
}: {
  service: ServiceState<TMeta>
  queryId: string
  events: readonly ProcessedCacheEvent[]
  touch: (queryId: string) => void
  getId: (item: unknown) => ItemId | undefined
  itemAdded: (meta: TMeta) => TMeta
  itemRemoved: (meta: TMeta) => TMeta
}): void {
  const context: QueryEventContext<TMeta> = {
    service,
    touch,
    getId,
    itemAdded,
    itemRemoved,
  }
  for (const event of events) {
    const query = service.queries.get(queryId)
    if (!query || queryPolicy(query.maintenance).responseMode === 'snapshot') return

    const { mergeEvents, replayVisibleEvents } = queryPolicy(query.maintenance)
    const shouldReplayVisible = replayVisibleEvents || isServerMaintained(maintenanceClass(query))
    if (mergeEvents) {
      const result = applyMergeEventToQuery(context, query, event)
      if (result === 'applied' || !shouldReplayVisible) continue
    }
    applyVisibleEventEffect(
      context,
      queryId,
      event,
      event.type === 'removed' ? 'remove' : 'replace',
    )
  }
}
