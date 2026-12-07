/**
 * useQueries — suspend on several independent queries in parallel.
 *
 * A single component calling `useQuery` more than once fetches sequentially under
 * Suspense: the first call throws its promise before the second ever runs, so N
 * queries cost N round-trips. `useQueries` starts every fetch first and throws one
 * combined promise — one suspension for the whole set:
 *
 * @example
 * ```tsx
 * function Dashboard() {
 *   const [people, announcements] = useQueries([
 *     q.people.find(),
 *     q.announcements.orderBy('createdAt', 'desc').limit(5),
 *   ])
 *   return <Overview people={people} announcements={announcements} />
 * }
 * ```
 *
 * Suspense-only by design. Multiple `{ suspense: false }` `useQueryResult` calls
 * already run in parallel, so compose those for the tagged-union style.
 * Reach for `useQueries` when one boundary needs several *unrelated* roots; when
 * the data is connected, prefer a single builder with `.related()`.
 */

import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import type { RelationalQueryState } from '../core/figbird.js'
import type { QueryInput, QueryInputBuilder } from '../core/queryDefinition.js'
import { suspensePromiseAll } from '../core/relationalQuery.js'
import { validateStaleTime } from '../core/staleTime.js'
import type { AnyQuery, QueryBuilderKind, QueryBuilderResult } from '../core/queryBuilder.js'
import type { Schema } from '../core/schema.js'
import { useFigbird } from './context.js'
import { projectSuspenseResult, type FigbirdLike, type SuspenseQueryResult } from './useQuery.js'

/**
 * Options for `useQueries`.
 */
export interface UseQueriesOptions {
  /**
   * Freshness tolerance in ms, shared by every query in the set
   * (see `UseQueryOptions.staleTime`).
   */
  staleTime?: number
}

/** A heterogeneous tuple erases each request's args while retaining its builder. */
type SchemaQueryInput<S extends Schema> = QueryInput<AnyQuery<S>>

/**
 * The `useQueries` call surface — declared once and shared by the root export
 * (schema-agnostic) and the `createHooks` kit (bound to a schema), like `UseQueryHook`.
 *
 * `useQueries` maps each input to its data. Cold reads suspend together and cold errors
 * throw to the ErrorBoundary.
 */
// The unbound root hook accepts builders from every schema. `any` is required here
// because QueryBuilder is intentionally invariant in its schema parameter.
// oxlint-disable-next-line @typescript-eslint/no-explicit-any
export interface UseQueriesHook<S extends Schema = any> {
  <Queries extends readonly SchemaQueryInput<S>[]>(
    queries: readonly [...Queries],
    options?: UseQueriesOptions,
  ): {
    [K in keyof Queries]: QueryBuilderResult<QueryInputBuilder<Queries[K]>>
  }
}

/** Metadata-bearing counterpart to `UseQueriesHook`. */
// oxlint-disable-next-line @typescript-eslint/no-explicit-any
export interface UseQueryResultsHook<S extends Schema = any> {
  <Queries extends readonly SchemaQueryInput<S>[]>(
    queries: readonly [...Queries],
    options?: UseQueriesOptions,
  ): {
    [K in keyof Queries]: SuspenseQueryResult<
      QueryBuilderResult<QueryInputBuilder<Queries[K]>>,
      QueryBuilderKind<QueryInputBuilder<Queries[K]>>
    >
  }
}

/**
 * Suspense-native hook for fetching several independent queries in parallel.
 *
 * ```tsx
 * const [person, settings] = useQueries([q.people.get(id), q.settings.get(orgId)])
 * ```
 *
 * All cold queries suspend together; the boundary resolves when the whole set has
 * data. See `UseQueriesHook` for the per-element contract.
 */
export const useQueries: UseQueriesHook = ((
  queries: readonly SchemaQueryInput<Schema>[],
  options?: UseQueriesOptions,
): unknown => useQueriesImpl(useFigbird(), queries, options)) as UseQueriesHook

/** Suspense-native parallel query hook that retains each query's result object. */
export const useQueryResults: UseQueryResultsHook = ((
  queries: readonly SchemaQueryInput<Schema>[],
  options?: UseQueriesOptions,
): unknown => useQueryResultsImpl(useFigbird(), queries, options)) as UseQueryResultsHook

/**
 * Instance-taking implementation behind the context-bound `useQueries`. @internal
 */
export function useQueriesImpl(
  figbird: FigbirdLike,
  queries: readonly SchemaQueryInput<Schema>[],
  options: UseQueriesOptions = {},
): unknown {
  const results = useQueryResultsImpl(figbird, queries, options)
  return useMemo(() => results.map(result => result.data), [results])
}

/** Instance-taking implementation behind `useQueryResults`. @internal */
export function useQueryResultsImpl(
  figbird: FigbirdLike,
  queries: readonly SchemaQueryInput<Schema>[],
  options: UseQueriesOptions = {},
): SuspenseQueryResult<unknown>[] {
  const staleTime =
    options.staleTime === undefined
      ? undefined
      : validateStaleTime(options.staleTime, 'useQueries(): staleTime')

  // figbird.query() interns refs by AST hash, so each element is reference-stable
  // across renders while retained (same reasoning as useQueryRef — no memoization
  // of the lookup itself). The array literal is rebuilt every render though, so pin
  // its identity element-wise: the subscription and snapshot cache key off actual
  // ref changes, and an evicted-then-re-interned ref is a new instance that
  // correctly busts the pin.
  const refs = useStableArray(queries.map(query => figbird.query(query)))
  const uniqueRefs = useMemo(() => [...new Set(refs)], [refs])
  // Avoid starting ungrouped cold fetches during render when a sibling has already
  // failed and this render is about to throw to its ErrorBoundary.
  const hasFailedRead = uniqueRefs.some(ref => ref.getSnapshot().status === 'error')
  if (!hasFailedRead) {
    for (const ref of uniqueRefs) ref.prepareRead?.(staleTime)
  }

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const unsubs = uniqueRefs.map(ref => ref.subscribe(onStoreChange, { staleTime }))
      return () => {
        for (const unsub of unsubs) unsub()
      }
    },
    [uniqueRefs, staleTime],
  )
  // useSyncExternalStore needs a stable snapshot value: rebuild the combined array
  // only when some element's state changed (element states are identity-cached by
  // RelationalQueryRef, so reference comparison is exact). Scoping the cache inside
  // useMemo avoids mutating a component-level ref during concurrent renders.
  const getSnapshot = useMemo(() => createTupleSnapshotReader(refs), [refs])

  const states = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  // Projected unconditionally so the hook order is identical across suspensions,
  // through the same projection as the single hook (a `.paginate()` element widens
  // with the loadMore family). Keyed on the pinned refs + identity-cached states,
  // so this only recomputes when an element's state actually changed.
  const results = useMemo(
    () =>
      states.map((state, i) => {
        const ref = refs[i]!
        return projectSuspenseResult(
          state,
          ref.kind() === 'paginate',
          () => ref.refetch(),
          () => ref.loadMore?.(),
        )
      }),
    [states, refs],
  )

  // Cold errors throw to the ErrorBoundary — the first one, matching useQuery's
  // "cold failure unmounts to the boundary" contract even while siblings are still
  // in flight. Deduplicate refs so repeated entries (e.g. `[q.people.get(a), q.people.get(b)]`
  // when `a === b`) only retry or release once instead of re-throwing on the duplicate.
  let firstError: Error | null = null
  const seenErrored = new Set<(typeof refs)[number]>()
  for (const [i, state] of states.entries()) {
    if (state.status === 'error') {
      const ref = refs[i]
      if (!ref || seenErrored.has(ref)) continue
      seenErrored.add(ref)
      if (ref.retryColdStart?.()) continue
      ref.releaseColdStart()
      firstError ??= state.error
    }
  }
  if (firstError) throw firstError

  // A retried failure can now suspend with its siblings. Prepare those siblings
  // with this reader's freshness policy before starting the parallel read.
  if (hasFailedRead) {
    for (const ref of uniqueRefs) ref.prepareRead?.(staleTime)
  }

  // suspensePromiseAll materializes each pending query's root, so the whole set
  // starts fetching before the throw — that parallelism is the point of this hook.
  // Pass all uniqueRefs (including warm unowned siblings prepared above) so a failed
  // sibling releases every unowned ref started by this render.
  const hasPending = refs.some((_, i) => states[i]?.status !== 'success')
  if (hasPending) {
    throw suspensePromiseAll(uniqueRefs)
  }

  return results
}

/** Keep equal query lists stable without mutating refs during render. */
function useStableArray<T>(next: T[]): T[] {
  const [pinned, setPinned] = useState(next)
  if (pinned.length !== next.length || next.some((value, i) => value !== pinned[i])) {
    setPinned(next)
    return next
  }
  return pinned
}

function createTupleSnapshotReader(
  refs: readonly { getSnapshot(): RelationalQueryState<unknown> }[],
): () => RelationalQueryState<unknown>[] {
  let prev: RelationalQueryState<unknown>[] = []
  return () => {
    const next = refs.map(ref => ref.getSnapshot())
    if (prev.length === next.length && next.every((state, i) => state === prev[i])) {
      return prev
    }
    prev = next
    return next
  }
}
