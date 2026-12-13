/**
 * Query classification — the single place that decides how a query node can be
 * maintained by the client:
 *
 * - **local-exact** — membership/order/values are provable from local state; realtime
 *   events merge into the cached result via the matcher.
 * - **server-window** — the query is windowed (`$limit`/`$skip`/`$sort` without
 *   `allPages`); the predicate is still locally evaluable, but unseen rows may enter
 *   or leave the window invisibly. Events whose effect on the window is provable
 *   merge locally (see queryStore's window maintenance); anything unprovable
 *   triggers a server refetch.
 * - **server-authoritative** — membership/order/values depend on server-only logic
 *   (`.server()`, `$select`, or operators the local matcher cannot evaluate); events
 *   always trigger a refetch.
 */

import { isPlainRecord } from './valueEquality.js'

export type QueryNodeClass = 'local-exact' | 'server-window' | 'server-authoritative'

/**
 * The single source of truth for which `$`-keys the client understands, shared with
 * the adapter matcher (which derives its strip/preserve lists from these) so
 * classification can never promise an operator the matcher will reject.
 */
export const LOCAL_QUERY_OPERATORS = new Set([
  '$in',
  '$nin',
  '$lt',
  '$lte',
  '$gt',
  '$gte',
  '$ne',
  '$or',
  '$and',
])
export const SERVER_WINDOW_QUERY_FILTERS = new Set(['$limit', '$skip', '$sort'])
/** Filters that change returned row shape, so their results are not canonical entities. */
export const PROJECTION_QUERY_FILTERS = new Set(['$select'])

/**
 * A single structured reason contributing to a query node's classification.
 * `code` is stable (assertable in tests, renderable in devtools); `detail` names the
 * specific operator or filter that triggered it.
 */
export interface ClassificationReason {
  code:
    | 'server-flag'
    | 'native-pagination'
    | 'select-projection'
    | 'server-only-operator'
    | 'server-decided'
    | 'empty-condition'
    | 'window-filter'
    | 'relational-filter'
    | 'snapshot'
    | 'custom-method'
  detail?: string
}

export interface ClassifyOptions {
  server?: boolean | undefined
  allPages?: boolean | undefined
  /**
   * Operator names the app has taught the client to evaluate (the adapter's custom
   * operator registry). They classify as local only at the top level of the query —
   * mirroring the adapter matcher, which peels custom operators off the top level;
   * nested usage (inside `$or`, or under a field) is server-authoritative.
   */
  localOperators?: ReadonlySet<string> | undefined
}

/** Explain-only affordances layered on top of classification. */
export interface ExplainNodeOptions extends ClassifyOptions {
  /** Override the default `.server()` reason when another plan owns server authority. */
  serverReasons?: readonly ClassificationReason[] | undefined
  /** `.snapshot()` — appends the snapshot reason (class is unaffected; realtime is manual). */
  snapshot?: boolean | undefined
  /**
   * An offset `.paginate()` root — each page runs as a `$limit`/`$skip` window,
   * so an otherwise local-exact node reports server-window.
   */
  paginatedRoot?: boolean | undefined
}

/**
 * Classify a query and retain the reasons for execution and diagnostics.
 */
export function explainQueryNode(
  query: unknown,
  {
    server,
    serverReasons,
    allPages,
    localOperators,
    snapshot,
    paginatedRoot,
  }: ExplainNodeOptions = {},
): { class: QueryNodeClass; reasons: ClassificationReason[] } {
  const authoritative: ClassificationReason[] = []
  if (server) {
    authoritative.push(
      ...(serverReasons ?? [{ code: 'server-flag' as const, detail: '.server()' }]),
    )
  }

  const window: ClassificationReason[] = []
  walkQueryKeys(query, (key, top, value) => {
    if (!key.startsWith('$')) {
      if (isEmptyCondition(value)) authoritative.push({ code: 'empty-condition', detail: key })
      return
    }
    if (PROJECTION_QUERY_FILTERS.has(key)) {
      authoritative.push({ code: 'select-projection', detail: key })
    } else if (SERVER_WINDOW_QUERY_FILTERS.has(key)) {
      // allPages neutralizes windows: the full result set is fetched, so
      // membership is locally provable regardless of $limit/$skip/$sort.
      if (!allPages) window.push({ code: 'window-filter', detail: key })
    } else if (!LOCAL_QUERY_OPERATORS.has(key) && !(top && localOperators?.has(key))) {
      authoritative.push({ code: 'server-only-operator', detail: key })
    } else if (
      (key === '$or' || key === '$and') &&
      Array.isArray(value) &&
      value.some(item => isEmptyCondition(item))
    ) {
      authoritative.push({ code: 'empty-condition', detail: key })
    }
  })

  let result: { class: QueryNodeClass; reasons: ClassificationReason[] }
  if (authoritative.length > 0) {
    result = { class: 'server-authoritative', reasons: [...authoritative, ...window] }
  } else if (window.length > 0) {
    result = { class: 'server-window', reasons: window }
  } else {
    result = { class: 'local-exact', reasons: [] }
  }

  if (snapshot) {
    result.reasons = [...result.reasons, { code: 'snapshot', detail: '.snapshot()' }]
  }
  if (paginatedRoot && result.class === 'local-exact') {
    result = {
      class: 'server-window',
      reasons: [
        ...result.reasons,
        { code: 'window-filter', detail: 'paginate() — each page is a $limit/$skip window' },
      ],
    }
  }
  return result
}

/**
 * The one traversal every query inspection shares: visit each object key
 * (before its children), recursing through nested objects and arrays. `top` is
 * true only for keys of the root object — the level the adapter matcher peels
 * custom operators from.
 *
 * Keys whose value is undefined are skipped. They never reach the server and are
 * not part of the cache key, so `{ $limit: undefined }` must classify as `{}` does:
 * the two share one cache entry.
 */
function walkQueryKeys(value: unknown, visit: QueryKeyVisitor): void {
  walkQueryKeysAtDepth(value, visit, true)
}

type QueryKeyVisitor = (key: string, top: boolean, value: unknown) => void

/**
 * A condition with nothing in it: `{ rank: {} }`, an `$or` branch `{}`, or either
 * of those once undefined values are dropped (`{ rank: { $gt: undefined } }`).
 * Transports and servers disagree about it. JSON sends the empty object, which one
 * server reads as "equals {}" and another as no condition; a query string omits it.
 * No local reading is safe, so the server decides.
 */
function isEmptyCondition(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    Object.entries(value).every(
      ([key, item]) =>
        item === undefined ||
        ((key === '$or' || key === '$and') && Array.isArray(item) && item.length === 0),
    )
  )
}

function walkQueryKeysAtDepth(value: unknown, visit: QueryKeyVisitor, top: boolean): void {
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) walkQueryKeysAtDepth(item, visit, false)
    return
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (child === undefined) continue
    visit(key, top, child)
    walkQueryKeysAtDepth(child, visit, false)
  }
}

/**
 * Why a root is server-authoritative by plan rather than by its operators: an
 * explicit `.server()`, and relational filters the client can't evaluate (see
 * `relationalFilterServerReasons`). Shared by root execution and explanation.
 */
export function rootServerReasons(
  explicitServer: boolean,
  relationalFilterReasons: readonly ClassificationReason[],
): ClassificationReason[] {
  return [
    ...(explicitServer ? [{ code: 'server-flag' as const, detail: '.server()' }] : []),
    ...relationalFilterReasons,
  ]
}

/** One plan shared by paginated-root execution and static explanation. */
export interface RootPaginationPlan {
  kind: 'offset' | 'sequential'
  /** Sequential continuations and server-authoritative roots are server-authoritative. */
  server: boolean
  /** Structured reasons used by `figbird.explain()`. */
  serverReasons: ClassificationReason[]
}

export function planRootPagination(
  nativeSequential: boolean,
  rootReasons: readonly ClassificationReason[],
): RootPaginationPlan {
  const serverReasons: ClassificationReason[] = []
  if (nativeSequential) {
    serverReasons.push({
      code: 'native-pagination',
      detail: 'adapter-native sequential pagination',
    })
  }
  serverReasons.push(...rootReasons)
  return {
    kind: nativeSequential ? 'sequential' : 'offset',
    server: serverReasons.length > 0,
    serverReasons,
  }
}

/** allPages for a root node: `.all()` drains every page; everything else is one page. */
export function rootAllPages(kind: string): boolean {
  return kind === 'all'
}

/**
 * A stored query's classification: `desc`/`config` are frozen at materialize time,
 * so this is computed once and carried on the `Query` record. `'get'` marks get
 * queries, which have no find classification.
 */
export type StoredQueryClass = QueryNodeClass | 'get'

/**
 * A query the client must not merge realtime events into blindly. Server-window
 * queries merge the provable subset of events and refetch for the rest;
 * server-authoritative queries always refetch. Get queries always merge.
 */
export function isServerMaintained(classification: StoredQueryClass): boolean {
  return classification === 'server-window' || classification === 'server-authoritative'
}

/**
 * Whether the query must retain the values returned by its own fetch. Explicit
 * refetch queries opt into that ownership; server-authoritative queries require it
 * because their membership, ordering, or values cannot be reproduced locally.
 */
export function usesFetchOwnedRows(
  classification: StoredQueryClass,
  realtime: 'merge' | 'refetch' | 'disabled' | undefined,
): boolean {
  return (
    realtime === 'refetch' ||
    ((realtime === undefined || realtime === 'merge') && classification === 'server-authoritative')
  )
}

/** One node of a `figbird.explain()` report. */
export interface ExplainNode {
  /** Root, dotted relation, or internal junction path (`'members#junction'`). */
  path: string
  service: string
  kind: 'find' | 'get' | 'paginate' | 'all' | 'custom'
  /** Present for an internal junction-service query in a two-hop relation. */
  role?: 'junction'
  class: QueryNodeClass
  reasons: ClassificationReason[]
  /** How realtime events on this node's service are handled. */
  realtime: 'merge' | 'refetch' | 'manual'
  /** Junction service name for transparent two-hop relations. */
  via?: string
}

export interface ExplainReport {
  nodes: ExplainNode[]
}
