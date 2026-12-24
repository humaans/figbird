/**
 * What a query shows: the server's last answer, every confirmed change that answer
 * has not seen, and the edits still waiting for a reply.
 *
 * Confirmed changes are folded into the answer as they arrive. Edits never are, so
 * undoing one is showing the answer again. Whenever a change could have an effect
 * the client can't work out, the result says so and the store reads the query again.
 */
import type { PageResponse, QueryResponse } from '../adapters/adapter.js'
import { servedLimit } from '../adapters/queryPage.js'
import { replicaOf } from './entityReplica.js'
import {
  isServerMaintained,
  type ClassificationReason,
  type StoredQueryClass,
} from './queryClassification.js'
import { queryPolicy } from './queryMaintenance.js'
import {
  entityKey,
  queryOfParams,
  type EntityKey,
  type EventType,
  type ItemId,
  type MatchResult,
  type PreviousRows,
  type ProcessedCacheEvent,
  type Query,
  type QueryAnswer,
  type QueuedEvent,
  type RowSource,
  type ServiceState,
  type TraceCause,
} from './queryTypes.js'
import { findInsertIndex } from './sort.js'
import { sameValue } from './valueEquality.js'

export function createServiceState<TMeta = Record<string, unknown>>(
  getId: (item: unknown) => ItemId | undefined,
): ServiceState<TMeta> {
  return { getId, entities: new Map(), queries: new Map(), itemQueryIndex: new Map() }
}

/** The net change to one row across a batch, or since a request was sent. */
export interface RowChange {
  itemId: EntityKey
  /** Null once deleted. */
  row: unknown
  type: EventType
  previousItem: unknown
  previousSource?: RowSource | undefined
  /** A removal notification can carry the row it removed. */
  removedItem?: unknown
  /** Another query's read shows this value. Its own event is still to come. */
  read?: boolean
  /** The first full copy of a row the user wrote. No event has to follow. */
  written?: boolean
  cause?: TraceCause | undefined
}

/** Join two changes to the same row. */
export function joinChanges(first: RowChange | undefined, next: RowChange): RowChange {
  if (!first) return next
  return {
    ...next,
    type: first.type === 'created' && next.type !== 'removed' ? 'created' : next.type,
    previousItem: first.previousItem,
    previousSource: first.previousSource,
    // The removed copy says nothing about the row before the first change.
    removedItem: first.removedItem,
  }
}

function isAllPages<TMeta>(query: Query<unknown, TMeta>): boolean {
  return 'allPages' in query.config && query.config.allPages === true
}

/** An unfiltered `.all()`, whose answer is the service's complete row set. */
export function isCompleteSetQuery<TMeta>(query: Query<unknown, TMeta>): boolean {
  const filters = Object.keys(queryOfParams(query.desc.params) ?? {})
  return (
    query.desc.method === 'find' &&
    !query.maintenance.isProjection &&
    !query.desc.page &&
    isAllPages(query) &&
    filters.every(key => key === '$sort')
  )
}

/** An `.all()` query that would hold every row its filter matches, if the filter is the server's. */
export function isWholeRowAllQuery<TMeta>(query: Query<unknown, TMeta>): boolean {
  return (
    query.desc.method === 'find' &&
    !query.desc.page &&
    isAllPages(query) &&
    query.maintenance.classification === 'local-exact' &&
    !query.maintenance.isProjection &&
    queryPolicy(query.maintenance).mergeEvents &&
    !query.config.matcher
  )
}

/** The page size the answer was served under. A server's default size is learned from a cut answer. */
function pageLimit<TMeta>(query: Query<unknown, TMeta>, meta: unknown): number | undefined {
  if (query.desc.method !== 'find' || isAllPages(query)) return undefined
  const { limit } = query.maintenance
  return limit === undefined ? query.observedPageCap : servedLimit(meta, limit)
}

/** Effective classification, reasons, and realtime strategy for diagnostics. */
export function inspectQueryMaintenance<TMeta>(query: Query<unknown, TMeta>): {
  classification: StoredQueryClass
  classificationReasons: readonly ClassificationReason[]
  realtimeStrategy: 'merge' | 'refetch' | 'manual'
} {
  const policy = queryPolicy(query.maintenance)
  const { observedPageCap, serverDecided } = query
  const capped = query.maintenance.classification === 'local-exact' && observedPageCap !== undefined
  let reasons = policy.classificationReasons
  if (serverDecided)
    reasons = reasons.concat({
      code: 'server-decided',
      detail: 'the server returned a row the filter rejects',
    })
  else if (observedPageCap !== undefined)
    reasons = reasons.concat({
      code: 'window-filter',
      detail: `observed server page cap: ${observedPageCap}`,
    })
  return {
    classification: capped ? 'server-window' : query.maintenance.classification,
    classificationReasons: reasons,
    realtimeStrategy:
      (capped || serverDecided) && policy.realtimeStrategy === 'merge'
        ? 'refetch'
        : policy.realtimeStrategy,
  }
}

function reportedTotal(meta: unknown): number | undefined {
  if (!meta || typeof meta !== 'object' || !('total' in meta)) return undefined
  return typeof meta.total === 'number' && meta.total >= 0 ? meta.total : undefined
}

export interface QueryContext<TMeta> {
  service: ServiceState<TMeta>
  itemAdded: (meta: TMeta) => TMeta
  itemRemoved: (meta: TMeta) => TMeta
}

/** Whether the answer already counted the row before this change, when that can be known. */
function wasCounted<TMeta>(
  query: Query<unknown, TMeta>,
  sentAt: number,
  change: RowChange,
): MatchResult {
  const { filterKeys } = queryPolicy(query.maintenance)
  const { matches } = query.maintenance
  const { type, removedItem, previousItem, previousSource } = change
  if (type === 'created') return previousItem == null ? false : 'unknown'
  if (removedItem != null && filterKeys?.every(key => Object.hasOwn(removedItem, key)))
    return matches(removedItem)
  if (previousItem == null) return filterKeys?.length === 0 ? true : 'unknown'
  if (
    previousSource === 'stale' ||
    (filterKeys?.length !== 0 &&
      typeof previousSource === 'object' &&
      previousSource.fetchTick > sentAt)
  )
    return 'unknown'
  return matches(previousItem)
}

/** Apply row changes to an answer. `reads` lists the changes only the server can resolve. */
export function applyChanges<TMeta>(
  { service, itemAdded, itemRemoved }: QueryContext<TMeta>,
  query: Query<unknown, TMeta>,
  answer: QueryAnswer<TMeta>,
  changes: Iterable<RowChange>,
): { answer: QueryAnswer<TMeta>; reads: RowChange[] } {
  const { maintenance, desc, serverDecided } = query
  const { compare, skip, classification } = maintenance
  const { responseMode } = queryPolicy(maintenance)
  const ownKey = desc.method === 'get' ? entityKey(desc.resourceId) : undefined
  // The server alone decides these results. All a client can know is that a row is gone.
  const opaque = responseMode !== 'entity'
  const limit = pageLimit(query, answer.meta)
  const paged = desc.method === 'find' && (desc.page !== undefined || limit !== undefined)
  const whole =
    !opaque && !skip && !(paged && (!limit || answer.rows.length + answer.hidden >= limit))
  const total = reportedTotal(answer.meta)
  const last = answer.rows.at(-1)

  let held: Map<EntityKey, unknown> | undefined
  const rowIn = (key: EntityKey) => {
    if (!held) {
      held = new Map()
      for (const row of answer.rows) {
        const id = service.getId(row)
        if (id !== undefined) held.set(entityKey(id), row)
      }
    }
    return held.get(key)
  }

  const reads: RowChange[] = []
  const replaced = new Map<EntityKey, unknown>()
  const placed: unknown[] = []
  let counted = 0
  let gone = 0
  let joined = 0
  for (const change of changes) {
    const { itemId, row } = change
    if (ownKey !== undefined && ownKey !== itemId) continue
    const old = rowIn(itemId)
    if (change.read && (opaque || (old === undefined && !change.written))) continue

    if (opaque) {
      reads.push(change)
      if (row !== null || old === undefined) continue
      replaced.set(itemId, null)
      gone++
      if (!paged) counted--
      continue
    }

    const match =
      row === null
        ? false
        : serverDecided || (classification === 'server-authoritative' && ownKey === undefined)
          ? 'unknown'
          : maintenance.matches(row)
    if (match === 'unknown') {
      reads.push(change)
      if (old !== undefined) replaced.set(itemId, row)
      continue
    }
    if (old !== undefined) {
      if (!match) {
        replaced.set(itemId, null)
        gone++
        counted--
        if (!whole) reads.push(change)
      } else if (compare && compare(old, row) !== 0) {
        replaced.set(itemId, null)
        placed.push(row)
        if (!whole) reads.push(change)
      } else replaced.set(itemId, row)
      continue
    }

    if (ownKey !== undefined) {
      if (match) placed.push(row)
      continue
    }
    if (!match && (whole || (!skip && !answer.hidden && total === answer.rows.length))) continue
    const { type, previousItem } = change
    const before = wasCounted(query, answer.sentAt, change)
    if (!match) {
      if (before === true || (before === 'unknown' && (skip || total !== undefined)))
        reads.push(change)
      continue
    }
    // The server left out a row that matched already, so our filter can't place it.
    if (
      type !== 'created' &&
      previousItem != null &&
      maintenance.matches(previousItem) === true &&
      (whole || !compare || last === undefined || compare(previousItem, last) < 0)
    ) {
      reads.push(change)
      continue
    }
    if (whole) {
      // Without its history, the notification could be a late one.
      if (before === 'unknown') reads.push(change)
      placed.push(row)
      joined++
      counted++
      continue
    }
    const order = compare && last !== undefined ? compare(row, last) : undefined
    const inside = !skip && order !== undefined && order < 0
    if (before === false) counted++
    if (
      skip ||
      before === 'unknown' ||
      (limit !== 0 && !compare) ||
      order === 0 ||
      (!inside && before === false && total !== undefined && total > answer.rows.length)
    )
      reads.push(change)
    if (inside) {
      placed.push(row)
      joined++
    }
  }

  if (!replaced.size && !placed.length && !counted) return { answer, reads }
  let { rows, meta } = answer
  if (replaced.size) {
    rows = rows.flatMap(row => {
      const id = service.getId(row)
      const next = id === undefined ? undefined : replaced.get(entityKey(id))
      return next === undefined ? [row] : next === null ? [] : [next]
    })
  } else rows = rows.slice()
  const next = rows as unknown[]
  for (const row of placed)
    next.splice(compare ? findInsertIndex(next, row, compare) : next.length, 0, row)
  if (limit !== undefined && next.length > limit) next.length = limit
  for (let n = counted; n > 0; n--) meta = itemAdded(meta)
  for (let n = counted; n < 0; n++) meta = itemRemoved(meta)
  return {
    answer: {
      ...answer,
      rows: next,
      meta,
      hidden: paged && !whole ? Math.max(0, answer.hidden + gone - joined) : answer.hidden,
      removed: ownKey !== undefined && !next.length && (gone > 0 || answer.removed === true),
    },
    reads,
  }
}

/** The answer with the edits still waiting for a reply on top. */
export function withEdits<TMeta>(
  context: QueryContext<TMeta>,
  query: Query<unknown, TMeta>,
  answer: QueryAnswer<TMeta>,
  confirmed: () => PreviousRows,
): QueryAnswer<TMeta> {
  if (queryPolicy(query.maintenance).responseMode !== 'entity') return answer
  const replica = replicaOf(context.service)
  const edits: RowChange[] = []
  for (const itemId of replica.edited) {
    // An answer sent after an accepted write has already seen it.
    const seen = replica.seesWrite(itemId, answer.sentAt)
    if (seen && !replica.hasOverlay(itemId)) continue
    // An edit can't bring in a row that matched already and the server left out.
    const previousItem = (seen ? replica.getBase(itemId) : replica.getSynced(itemId)) ?? null
    edits.push({
      itemId,
      row: replica.getProjected(itemId) ?? null,
      previousItem,
      type: previousItem === null ? 'created' : 'patched',
    })
  }
  const shown = edits.length ? applyChanges(context, query, answer, edits).answer : answer
  return query.relatedEdits ? withRelated(context, query, shown, confirmed()) : shown
}

/** Move rows in or out of a complete list when a related row changed its filter's result. */
export function withRelated<TMeta>(
  { service, itemAdded, itemRemoved }: QueryContext<TMeta>,
  query: Query<unknown, TMeta>,
  answer: QueryAnswer<TMeta>,
  before: PreviousRows,
): QueryAnswer<TMeta> {
  const { matches, compare, classification } = query.maintenance
  if (query.desc.method !== 'find' || query.serverDecided || isServerMaintained(classification))
    return answer
  const crossed = (row: unknown, to: boolean) => matches(row) === to && matches(row, before) === !to
  let { meta } = answer
  const shown = new Set<EntityKey>()
  const rows = answer.rows.filter(row => {
    const id = service.getId(row)
    if (id !== undefined) shown.add(entityKey(id))
    if (!crossed(row, false)) return true
    meta = itemRemoved(meta)
    return false
  })
  for (const [key, row] of service.entities) {
    if (shown.has(key) || !crossed(row, true)) continue
    rows.splice(compare ? findInsertIndex(rows, row, compare) : rows.length, 0, row)
    meta = itemAdded(meta)
  }
  return meta === answer.meta && rows.length === answer.rows.length
    ? answer
    : { ...answer, rows, meta }
}

/** Replace or hide one row in an answer whose membership something else maintains. */
export function showInAnswer<TMeta>(
  { service, itemRemoved }: QueryContext<TMeta>,
  query: Query<unknown, TMeta>,
  answer: QueryAnswer<TMeta>,
  event: ProcessedCacheEvent,
): QueryAnswer<TMeta> {
  const index = answer.rows.findIndex(row => {
    const id = service.getId(row)
    return id !== undefined && entityKey(id) === event.itemId
  })
  if (index === -1) return answer
  const rows = answer.rows.slice()
  if (event.type !== 'removed') {
    rows[index] = service.entities.get(event.itemId) ?? event.item
    return { ...answer, rows }
  }
  rows.splice(index, 1)
  // Only the server can refill a page. A projected one keeps its reported total.
  const meta = query.maintenance.isProjection ? answer.meta : itemRemoved(answer.meta)
  return { ...answer, rows, meta, hidden: answer.hidden + 1 }
}

interface Omissions {
  kind: 'removed' | 'unknown'
  ids: ReadonlySet<EntityKey>
  /** Rows were added whose position only the server knows. */
  unplaced?: boolean
}

export type StoreResponse<TMeta> = (
  | QueryResponse<unknown, TMeta | undefined>
  | PageResponse<unknown[], TMeta>
) & { omissions?: Omissions }

/** Whether a list would hold the newer version elsewhere, or not at all. */
function moves<TMeta>(query: Query<unknown, TMeta>, item: unknown, newer: unknown): boolean {
  const { matches, compare } = query.maintenance
  return (
    query.desc.method === 'find' &&
    (matches(newer) === false || (compare !== undefined && compare(item, newer) !== 0))
  )
}

/**
 * What a response teaches the row cache. A row the cache knows a newer version of is
 * left alone. An answer from before a version we held when asking is a failed read.
 * `unsure` says that some version could not be ordered against the response, so the
 * query needs another read.
 */
export function learnFromResponse<TMeta>({
  service,
  query,
  rows,
  omissions,
  sentAt,
  changes,
  isItemStale,
  cause,
}: {
  service: ServiceState<TMeta>
  query: Query<unknown, TMeta>
  rows: readonly unknown[]
  omissions: Omissions | undefined
  sentAt: number
  /** Confirmed changes since the request was sent. */
  changes: ReadonlyMap<EntityKey, RowChange>
  isItemStale: (current: unknown, next: unknown) => boolean
  cause: TraceCause | undefined
}): { events: QueuedEvent[]; unsure: boolean; recheck: Set<string>; written: EntityKey[] } {
  const replica = replicaOf(service)
  const events: QueuedEvent[] = []
  const recheck = new Set<string>()
  const written: EntityKey[] = []
  const { isProjection } = query.maintenance
  const isEntity = queryPolicy(query.maintenance).responseMode === 'entity'
  let unsure = omissions?.unplaced ?? false
  const learn = (type: EventType, item: unknown) =>
    events.push({
      mode: 'server',
      source: 'fetch',
      serviceName: query.desc.serviceName,
      type,
      fetchQueryId: query.queryId,
      item,
      sentAt,
      ...(cause ? { cause } : {}),
    })
  for (const item of rows) {
    const id = service.getId(item)
    if (id === undefined) continue
    const key = entityKey(id)
    const known = replica.getSynced(key)
    if (changes.get(key)?.row === null) continue
    const newer = known !== undefined && isItemStale(known, item)
    // The server owns these values, so only the server can bring them up to date.
    if (!isEntity && newer && replica.confirmedSince(key, sentAt)) unsure = true
    if (isProjection) continue
    if (replica.hasPrivateBase(key, sentAt)) {
      unsure = true
      continue
    }
    if (
      isEntity &&
      !changes.has(key) &&
      (replica.predatesAcceptedWrite(key, item, isItemStale) ||
        (newer && !replica.confirmedSince(key, sentAt) && moves(query, item, known)))
    )
      throw new Error(
        `figbird: ${query.desc.serviceName} answered with an older row than one it already sent`,
      )
    if (newer) continue
    if (
      replica.confirmedSince(key, sentAt) &&
      !isItemStale(item, known) &&
      !sameValue(known, item)
    ) {
      unsure = true
      continue
    }
    if (replica.hasPrivateBase(key)) written.push(key)
    learn(known === undefined ? 'created' : 'updated', item)
  }
  for (const key of omissions?.ids ?? []) {
    const accepted = replica.accepted(key)
    if (!accepted || changes.has(key)) continue
    if (accepted.at > sentAt) unsure = true
    else if (omissions?.kind === 'removed') learn('removed', accepted.item)
    else
      for (const id of service.itemQueryIndex.get(key) ?? [])
        if (id !== query.queryId && service.queries.get(id)?.rows.kind === 'entities')
          recheck.add(id)
  }
  return { events, unsure, recheck, written }
}

/** A response's rows as the cache knows them, and the ones it knows another version of. */
export function matchKnownRows<TMeta>(
  service: ServiceState<TMeta>,
  query: Query<unknown, TMeta>,
  rows: readonly unknown[],
): { rows: readonly unknown[]; newer: Map<EntityKey, RowChange> } {
  const newer = new Map<EntityKey, RowChange>()
  if (queryPolicy(query.maintenance).rowSource !== 'entities') return { rows, newer }
  const replica = replicaOf(service)
  const shared = rows.map(item => {
    const id = service.getId(item)
    if (id === undefined) return item
    const itemId = entityKey(id)
    const row = replica.getSynced(itemId)
    if (row === undefined || row === item) return item
    if (sameValue(row, item)) return row
    newer.set(itemId, { itemId, row, type: 'updated', previousItem: item, read: true })
    return item
  })
  return { rows: shared, newer }
}

interface LoggedChange {
  at: number
  change: RowChange
}

/** Confirmed changes that a request still out may not have seen. */
export class ChangeLog {
  readonly #services = new Map<string, { requests: Set<number>; changes: LoggedChange[] }>()

  begin(serviceName: string, sentAt: number): void {
    let log = this.#services.get(serviceName)
    if (!log) this.#services.set(serviceName, (log = { requests: new Set(), changes: [] }))
    log.requests.add(sentAt)
  }

  end(serviceName: string, sentAt: number): void {
    const log = this.#services.get(serviceName)
    if (!log) return
    log.requests.delete(sentAt)
    if (!log.requests.size) this.#services.delete(serviceName)
    else {
      const oldest = Math.min(...log.requests)
      if (log.changes[0] && log.changes[0].at <= oldest)
        log.changes = log.changes.filter(({ at }) => at > oldest)
    }
  }

  record(serviceName: string, at: number, changes: Iterable<RowChange>): void {
    const log = this.#services.get(serviceName)
    if (log) for (const change of changes) if (!change.read) log.changes.push({ at, change })
  }

  since(serviceName: string, sentAt: number): Map<EntityKey, RowChange> {
    const changes = new Map<EntityKey, RowChange>()
    for (const { at, change } of this.#services.get(serviceName)?.changes ?? [])
      if (at > sentAt) changes.set(change.itemId, joinChanges(changes.get(change.itemId), change))
    return changes
  }

  clear(): void {
    this.#services.clear()
  }
}
