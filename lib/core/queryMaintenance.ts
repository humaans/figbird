import type { QueryLifecycleConfig } from './queryIdentity.js'
import {
  explainQueryNode,
  type ClassificationReason,
  isServerMaintained,
  usesFetchOwnedRows,
  type StoredQueryClass,
} from './queryClassification.js'
import { isCustomOperator, matchOperators, type ServicePolicy } from './queryOperators.js'
import { buildComparator, type ValueComparator } from './sort.js'
import {
  isPlainGet,
  queryOfParams,
  type MatchResult,
  type PreviousRows,
  type QueryDescriptor,
  type QueryConfig,
} from './queryTypes.js'

export type FetchResponseMode = 'entity' | 'projection' | 'snapshot' | 'fetch-owned'

export interface QueryMaintenance {
  classification: StoredQueryClass
  matches: (item: unknown, before?: PreviousRows) => MatchResult
  matchesLocal: (item: unknown) => MatchResult
  compare: ((a: unknown, b: unknown) => number) | undefined
  limit: number | undefined
  skip: number
  /** The server may return request-specific fields. Never publish these rows as entities. */
  isProjection: boolean
}

/** Immutable execution rules kept out of subscriber-visible query state. */
interface QueryPolicy {
  /** A find by ID is interchangeable with an ordinary identity lookup. */
  canUseIdFilter: boolean
  classificationReasons: readonly Readonly<ClassificationReason>[]
  /** Top-level filter keys, or null when a custom matcher decides which fields matter. */
  filterKeys: readonly string[] | null
  responseMode: FetchResponseMode
  /** Preferred row ownership; missing IDs still force a query to retain its own values. */
  rowSource: 'entities' | 'values'
  /** Whether event replay may change membership through the local matcher. */
  mergeEvents: boolean
  /** Keep visible row values current when a membership merge cannot be proved. */
  replayVisibleEvents: boolean
  refetchEvents: boolean
  realtimeStrategy: 'manual' | 'refetch' | 'merge'
}

const policies = new WeakMap<QueryMaintenance, Readonly<QueryPolicy>>()

export function queryPolicy(maintenance: QueryMaintenance): Readonly<QueryPolicy> {
  const policy = policies.get(maintenance)
  if (!policy) throw new Error('figbird: query maintenance has not been compiled')
  return policy
}

/** Split window operators off a query so the rest can feed the local matcher. */
function splitWindow(q: Record<string, unknown> | undefined): {
  filters: Record<string, unknown> | undefined
  sort: Record<string, number> | undefined
  limit: number | undefined
  skip: number
} {
  if (!q) return { filters: undefined, sort: undefined, limit: undefined, skip: 0 }
  const { $sort, $limit, $skip, ...filters } = q
  let sort: Record<string, number> | undefined
  if ($sort && typeof $sort === 'object' && !Array.isArray($sort)) {
    const definedEntries = Object.entries($sort as Record<string, number | undefined>).filter(
      (entry): entry is [string, number] => entry[1] !== undefined,
    )
    if (definedEntries.length > 0) sort = Object.fromEntries(definedEntries)
  }
  return {
    filters: Object.keys(filters).length > 0 ? filters : undefined,
    sort,
    limit: $limit as number | undefined,
    skip: ($skip as number | undefined) ?? 0,
  }
}

/** Resolve immutable query rules once, preserving the distinct matcher inputs. */
export function compileQueryMaintenance({
  desc,
  config,
  defaultSort,
  compare,
  localOperators,
  operators,
  isDraft,
  isIdField,
  matcher: baseMatcher,
}: {
  desc: QueryDescriptor
  config: QueryConfig & QueryLifecycleConfig
  defaultSort: Record<string, number> | undefined
  compare: ValueComparator
  operators?: ServicePolicy | undefined
  isDraft: (item: unknown) => boolean
  isIdField: (field: string) => boolean
  localOperators: ReadonlySet<string>
  matcher: (query: Record<string, unknown> | undefined) => QueryMaintenance['matches']
}): QueryMaintenance {
  const query = queryOfParams(desc.params)
  const explanation = explainQueryNode(query, {
    server: config.server,
    nativePage: desc.method === 'find' && desc.page !== undefined,
    getParams: desc.method === 'get' && !isPlainGet(desc.params),
    operators,
    allPages: desc.method === 'get' || ('allPages' in config && config.allPages === true),
    localOperators,
    snapshot: config.realtime === 'disabled' && !config.liveCursorPage,
  })
  const { isProjection } = explanation
  const realtime = config.skip ? 'disabled' : config.realtime
  // The same proof governs cache seeds, batched gets and omission checks.
  const canUseIdFilter =
    !isProjection &&
    !Array.from(localOperators).some(isIdField) &&
    !(operators && operators !== 'server' && Object.keys(operators).some(isIdField))
  const classification = desc.method === 'get' && !isProjection ? 'get' : explanation.class
  const responseMode: FetchResponseMode =
    realtime === 'disabled' && !(config.liveCursorPage && isProjection)
      ? 'snapshot'
      : isProjection
        ? 'projection'
        : usesFetchOwnedRows(classification, realtime)
          ? 'fetch-owned'
          : 'entity'
  const { filters, sort, limit, skip } = splitWindow(query)
  const effectiveSort = sort ?? defaultSort
  const keys = Object.keys(filters ?? {}).filter(key => filters?.[key] !== undefined)
  const custom = keys.some(key => isCustomOperator(key, operators, localOperators))
  const matcher = (input: Record<string, unknown> | undefined): QueryMaintenance['matches'] => {
    if (!custom) return baseMatcher(input)
    const match =
      operators && operators !== 'server'
        ? matchOperators(input, desc.serviceName, operators, baseMatcher)
        : baseMatcher(input)
    // An arbitrary predicate may read any field. Missing fields on a draft
    // cannot establish either membership or exclusion.
    return (item, before) => (isDraft(item) ? 'unknown' : match(item, before))
  }
  // Local reads also serve queries with realtime disabled. Find matchers receive
  // only predicates here, while realtime matchers retain the original query input.
  let localMatcher: ((item: unknown) => MatchResult) | undefined
  const maintenance: QueryMaintenance = {
    classification,
    matches:
      realtime === 'merge' && classification !== 'server-authoritative'
        ? matcher(query)
        : () => false,
    matchesLocal: item => (localMatcher ??= matcher(filters))(item),
    compare: effectiveSort ? buildComparator(effectiveSort, compare) : undefined,
    limit,
    skip,
    isProjection,
  }
  policies.set(maintenance, {
    canUseIdFilter,
    filterKeys: config.matcher || custom ? null : keys,
    classificationReasons: Object.freeze(
      (classification !== 'get' ? explanation.reasons : []).map(reason => Object.freeze(reason)),
    ),
    responseMode,
    rowSource:
      responseMode !== 'entity' || config.fetchPolicy === 'network-only' ? 'values' : 'entities',
    mergeEvents: realtime === 'merge',
    replayVisibleEvents:
      realtime === 'refetch' ||
      config.fetchPolicy === 'network-only' ||
      isServerMaintained(classification),
    refetchEvents: realtime === 'refetch',
    realtimeStrategy:
      realtime === 'disabled'
        ? 'manual'
        : realtime === 'refetch' || isServerMaintained(classification)
          ? 'refetch'
          : 'merge',
  })
  return maintenance
}
