/** Query hooks for relational builders and definitions. */

import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { AnyQuery, QueryBuilderKind, QueryBuilderResult } from '../core/queryBuilder.js'
import {
  type QueryInput,
  type RelationalPaginationState,
  type RelationalQueryState,
} from '../core/figbird.js'
import type { ColdReadGroup } from '../core/relationalQuery.js'
import type { Schema } from '../core/schema.js'
import { validateStaleTime } from '../core/staleTime.js'
import { useFigbird } from './context.js'

/**
 * The `loadMore` family exposed by paginated queries — the shape both result types
 * widen with when the builder used `.paginate(...)`.
 */
export interface PaginationControls {
  loadMore: () => void
  hasMore: boolean
  isLoadingMore: boolean
  loadMoreError: Error | null
  total: number | undefined
}

/**
 * State for the relational query hook.
 *
 * `error` on the success arm is non-null when the most recent refetch failed while
 * previous data is still being served — show a toast/banner, keep the screen. The
 * `error` status only occurs for cold failures (no data was ever produced).
 *
 * For paginated builders the success arm widens with the `loadMore` family, exactly
 * like the Suspense result. The two modes carry the same query contract.
 */
export type RelationalQueryResult<
  T,
  TKind extends 'find' | 'get' | 'paginate' | 'all' | 'custom' = 'find',
> =
  | {
      status: 'idle' | 'loading'
      data: null
      error: null
      isFetching: boolean
      refetch: () => void
    }
  | ({
      status: 'success'
      data: T
      error: Error | null
      isFetching: boolean
      refetch: () => void
    } & (TKind extends 'paginate' ? PaginationControls : unknown))
  | {
      status: 'error'
      data: null
      error: Error
      isFetching: boolean
      refetch: () => void
    }

/** The slice of an interned RelationalQueryRef the hooks consume. @internal */
export interface QueryRefLike<T> {
  subscribe(
    fn: (state: RelationalQueryState<T>) => void,
    options?: { staleTime?: number | undefined },
  ): () => void
  getSnapshot(): RelationalQueryState<T>
  prepareRead?(staleTime?: number): void
  refetch(): void
  loadMore?(): void
  readonly coldReadGroup?: ColdReadGroup
  setColdReadGroup(group: ColdReadGroup): void
  suspensePromise(): Promise<void>
  releaseColdStart(observed?: boolean): void
  retryColdStart?(): boolean
  hash(): string
  kind(): 'find' | 'get' | 'paginate' | 'all' | 'custom'
}

/** The slice of a Figbird instance the query hooks need. @internal */
export interface FigbirdLike {
  query<Args, B extends AnyQuery>(
    queryOrBuilder: QueryInput<B, Args>,
  ): QueryRefLike<QueryBuilderResult<B>>
}

// Default idle state for skipped queries
const idleState: RelationalQueryState<null> = {
  status: 'idle',
  data: null,
  error: null,
  isFetching: false,
}

/**
 * Result shape for `useQueryResult`. Data is guaranteed to belong to the exact query key
 * the caller passed in. The hook suspends on cold reads and throws cold errors to the
 * nearest ErrorBoundary. There is no "previous data". Parameter changes re-suspend.
 *
 * `error` is non-null when a *refetch* failed while previous data is still being served
 * (a background revalidation, realtime-triggered refetch, or manual `refetch()` that
 * errored). The screen stays mounted with the last good `data`; show a toast or inline
 * banner and let the next successful fetch clear it. Only a cold read with no data ever
 * produced throws to the ErrorBoundary.
 *
 * To keep the old UI committed across a param change, wrap the state update that drives
 * the new key in `startTransition`. React will hold the previous render visible while
 * the new data resolves; `useTransition`'s `isPending` is the right signal for "the user
 * asked for new data and we're catching up". `isFetching` here is purely about an
 * in-flight fetch on the current key (e.g. SWR background revalidation).
 *
 * ```tsx
 * const [isPending, startTransition] = useTransition()
 * const showSpinner = useDelayedFlag(isPending, 400)
 * ```
 *
 * For paginated builders (`.paginate({ pageSize })`), the result widens to include
 * `loadMore`, `hasMore`, `isLoadingMore`, `loadMoreError`, and (if `includeTotal: true`
 * was set) `total`. The pagination shape is selected by the second type
 * parameter, which the hook infers from the builder's `TKind`.
 */
export type SuspenseQueryResult<
  T,
  TKind extends 'find' | 'get' | 'paginate' | 'all' | 'custom' = 'find',
> = {
  data: T
  error: Error | null
  isFetching: boolean
  refetch: () => void
} & (TKind extends 'paginate' ? PaginationControls : unknown)

/**
 * Options shared by the data and result hooks.
 */
export interface UseQueryOptions {
  /**
   * Skip the query entirely — nothing is fetched and `data` is `undefined` (the result
   * type widens to `T | undefined` accordingly). Use for conditional fetching where the
   * consuming code is gated behind the same condition.
   */
  skip?: boolean
  /**
   * Freshness tolerance in ms: if the query's data is younger than this on mount, the
   * background SWR revalidation is skipped. Defaults to the instance's `staleTime` (five
   * minutes unless configured); `0` revalidates on every mount and `Infinity` is
   * cache-first. Not part of query identity — readers with different tolerances share the
   * cache entry, and the most demanding one keeps it freshest.
   */
  staleTime?: number
}

/** Options for `useQueryResult`. */
export interface UseQueryResultOptions extends UseQueryOptions {
  /**
   * Opt out of Suspense and return the tagged result union. This option must remain
   * static for the lifetime of the call site. Defaults to `true`.
   */
  suspense?: boolean
}

/**
 * `data` widens to `T | undefined` when the options could skip the query; without a
 * (possibly-true) `skip`, `data` stays `T`.
 */
export type SkipAware<T, O extends UseQueryOptions> = O extends unknown
  ? 'skip' extends keyof O
    ? true extends O['skip']
      ? T | undefined
      : T
    : T
  : never

/**
 * The data-only `useQuery` call surface. Declared once and shared by the root export
 * and the schema-bound `createHooks` result.
 */
// The unbound root hook accepts builders from every schema. `any` is required here
// because QueryBuilder is intentionally invariant in its schema parameter.
// oxlint-disable-next-line @typescript-eslint/no-explicit-any
export interface UseQueryHook<S extends Schema = any> {
  <Args, B extends AnyQuery<S>, O extends UseQueryOptions = Record<string, never>>(
    query: QueryInput<B, Args>,
    options?: O,
  ): SkipAware<QueryBuilderResult<B>, O>
  // Nullable input is the conditional-query form: `useQuery(id ? q.issues.get(id) : null)`.
  <Args, B extends AnyQuery<S>, O extends UseQueryOptions = Record<string, never>>(
    query: QueryInput<B, Args> | null,
    options?: O,
  ): QueryBuilderResult<B> | undefined
}

/** The metadata-bearing query hook, including its explicit non-Suspense mode. */
// oxlint-disable-next-line @typescript-eslint/no-explicit-any
export interface UseQueryResultHook<S extends Schema = any> {
  <Args, B extends AnyQuery<S>>(
    query: QueryInput<B, Args>,
    options: UseQueryResultOptions & { suspense: false },
  ): RelationalQueryResult<QueryBuilderResult<B>, QueryBuilderKind<B>>
  <Args, B extends AnyQuery<S>, O extends UseQueryResultOptions = Record<string, never>>(
    query: QueryInput<B, Args>,
    options?: O,
  ): SuspenseQueryResult<SkipAware<QueryBuilderResult<B>, O>, QueryBuilderKind<B>>
  <Args, B extends AnyQuery<S>>(
    query: QueryInput<B, Args> | null,
    options: UseQueryResultOptions & { suspense: false },
  ): RelationalQueryResult<QueryBuilderResult<B>, QueryBuilderKind<B>>
  <Args, B extends AnyQuery<S>, O extends UseQueryResultOptions = Record<string, never>>(
    query: QueryInput<B, Args> | null,
    options?: O,
  ): SuspenseQueryResult<QueryBuilderResult<B> | undefined, QueryBuilderKind<B>>
}

/**
 * Suspense-native data hook for relational queries.
 *
 * ```tsx
 * function IssueDetail({ id }: { id: number }) {
 *   const issue = useQuery(figbird.q.issues.get(id).related('comments'))
 *   return <div>{issue.title} ({issue.comments.length})</div>
 * }
 * ```
 *
 * Cold reads suspend, errors throw, and param changes re-suspend. To preserve the old UI
 * across a param change, wrap the param state update in `startTransition` — React keeps
 * the previous render committed while the new data resolves.
 */
export const useQuery: UseQueryHook = ((query: unknown, options?: UseQueryOptions): unknown =>
  useQueryImpl(useFigbird(), query, options)) as UseQueryHook

/**
 * Suspense-native result hook for metadata, refetching, and pagination controls.
 * Pass `{ suspense: false }` to receive the explicit tagged union instead.
 */
export const useQueryResult: UseQueryResultHook = ((
  query: unknown,
  options?: UseQueryResultOptions,
): unknown => useQueryResultImpl(useFigbird(), query, options)) as UseQueryResultHook

/**
 * Instance-taking dispatch behind the context-bound `useQuery`. Resolves the
 * interned RelationalQueryRef (or null for skips) and hands it to the shared hook
 * body. @internal
 */
export function useQueryImpl(
  figbird: FigbirdLike,
  query: unknown,
  options: UseQueryOptions = {},
): unknown {
  const result = useQueryResultImpl(figbird, query, options)
  return result.data
}

/** Instance-taking implementation behind `useQueryResult`. @internal */
export function useQueryResultImpl(
  figbird: FigbirdLike,
  query: unknown,
  options: UseQueryResultOptions = {},
): RelationalQueryResult<unknown> | SuspenseQueryResult<unknown> {
  let qRef: QueryRefLike<unknown> | null = null
  if (!options.skip && query !== null) {
    qRef = figbird.query(query as QueryInput<AnyQuery>)
  }
  // Every input shape ends at the same single hook call, so the hook sequence is stable
  // when a request flips null <-> real or `skip` toggles.
  return useQueryResultForRef(qRef, options)
}

/** Inert pagination fields for skipped or not-yet-settled paginated queries. @internal */
export const idlePagination: RelationalPaginationState = {
  hasMore: false,
  isLoadingMore: false,
  loadMoreError: null,
  total: undefined,
}

/**
 * Project a query state onto the suspense result shape — `{ data, error, isFetching,
 * refetch }`, widened with the `loadMore` family when the ref is paginated. Shared by
 * `useQueryResult` and `useQueryResults` so the projections cannot drift. @internal
 */
export function projectSuspenseResult<TData>(
  state: {
    data: TData
    error: Error | null
    isFetching: boolean
    pagination?: RelationalPaginationState
  },
  isPaginated: boolean,
  refetch: () => void,
  loadMore: () => void,
): SuspenseQueryResult<TData> & Partial<PaginationControls> {
  const base = { data: state.data, error: state.error, isFetching: state.isFetching, refetch }
  return isPaginated ? { ...base, loadMore, ...(state.pagination ?? idlePagination) } : base
}

/**
 * The shared hook body. `qRef` is reference-stable across renders while subscribed
 * because `figbird.query()` interns refs by AST hash — no memoization here. (If the
 * ref was evicted between renders, this picks up the freshly interned instance
 * instead of pinning the stale one.) A null `qRef` is a skipped query: either
 * `skip: true` or a nullable request whose factory was never called.
 */
function useQueryResultForRef<T>(
  qRef: QueryRefLike<T> | null,
  options: UseQueryResultOptions,
): RelationalQueryResult<T> | SuspenseQueryResult<T> {
  const { suspense = true } = options
  const staleTime =
    options.staleTime === undefined
      ? undefined
      : validateStaleTime(options.staleTime, 'useQuery(): staleTime')

  if (suspense) qRef?.prepareRead?.(staleTime)

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!qRef) return () => {}
      return qRef.subscribe(onStoreChange, { staleTime })
    },
    [qRef, staleTime],
  )
  const getSnapshot = useCallback((): RelationalQueryState<T> => {
    if (!qRef) return idleState as RelationalQueryState<T>
    return qRef.getSnapshot()
  }, [qRef])
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  const refetch = useCallback(() => qRef?.refetch(), [qRef])
  const loadMore = useCallback(() => qRef?.loadMore?.(), [qRef])
  const isPaginated = qRef !== null && qRef.kind() === 'paginate'

  // The tagged-union projection is memoized unconditionally so the hook order is
  // identical in both suspense modes (the option must still be static per call site).
  // Paginated builders widen the success arm with the loadMore family, exactly like
  // the suspense projection below.
  const taggedResult = useMemo((): RelationalQueryResult<T> => {
    if (state.status === 'success') {
      const base = {
        status: 'success' as const,
        data: state.data,
        error: state.error,
        isFetching: state.isFetching,
        refetch,
      }
      return (
        isPaginated ? { ...base, loadMore, ...(state.pagination ?? idlePagination) } : base
      ) as RelationalQueryResult<T>
    }
    if (state.status === 'error') {
      return {
        status: 'error',
        data: null,
        error: state.error,
        isFetching: state.isFetching,
        refetch,
      }
    }
    return {
      status: state.status,
      data: null,
      error: null,
      isFetching: state.isFetching,
      refetch,
    }
  }, [state, refetch, loadMore, isPaginated])

  if (!suspense) return taggedResult

  if (!qRef) {
    // Always the widened shape: a null-args skip can't know the definition's kind
    // (build never ran), and inert pagination fields on a non-paginated result are
    // hidden by the static type.
    const skippedResult = {
      data: undefined as unknown as T,
      error: null,
      isFetching: false,
      refetch,
      loadMore,
      ...idlePagination,
    }
    return skippedResult
  }

  // `status: 'error'` only occurs for cold failures (no data was ever produced) —
  // a refetch failure with data present stays on the success arm with `error` set.
  if (state.status === 'error') {
    if (qRef.retryColdStart?.()) throw qRef.suspensePromise()
    // Deferred self-eviction: nothing committed, so nothing will ever unsubscribe
    // this ref — releasing it here is what makes an error-boundary retry cold-start
    // a fresh query instead of instantly re-throwing the same settled error.
    qRef.releaseColdStart()
    throw state.error
  }
  if (state.status !== 'success') {
    throw qRef.suspensePromise()
  }

  return projectSuspenseResult(state, isPaginated, refetch, loadMore)
}
