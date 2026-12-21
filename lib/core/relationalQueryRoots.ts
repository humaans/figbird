import type { PageCursor } from '../adapters/adapter.js'
import { PageTotal, reportedPageTotal } from './pageChain.js'
import type { PageContinuation, QueryPage } from '../adapters/queryPage.js'
import type { QueryRef } from './queryRef.js'
import type {
  PageRemovalListener,
  ProcessedCacheEvent,
  QueryExecutionOptions,
  QueryGraphRef,
  QueryState,
} from './queryTypes.js'

/** The relational engine's adapter-neutral view of its root rows. */
export interface RootSnapshot {
  phase: 'loading' | 'error' | 'ready'
  /** Valid when phase is 'ready'. Identity is stable while the underlying data is. */
  rows: unknown[]
  isFetching: boolean
  error: Error | null
}

/** Adapter-neutral metadata attached to the relational root query. */
export type RootMetadata = Omit<QueryPage, 'rows'>

/** Common lifecycle for a single-query root and an accumulating page root. */
export interface RootSource {
  snapshot(): RootSnapshot
  metadata(): RootMetadata
  setStaleTime(staleTime: number): void
  ensureFresh(staleTime?: number, graph?: QueryGraphRef, fetchedAfter?: number): void
  refetch(graph?: QueryGraphRef): void
  /** Refetch the loaded rows through the store's reconcile gate (cooldown, hidden tab). */
  reconcile(): void
  teardown(): void
  queryIds(): string[]
}

/** Pagination metadata exposed by `.paginate(...)` queries. */
export interface RelationalPaginationState {
  /** Sticky while `loadMore()` is in flight. */
  hasMore: boolean
  isLoadingMore: boolean
  loadMoreError: Error | null
  /** Present when page one requested a total and the adapter supplied one. */
  total: number | undefined
}

/** Stable, adapter-neutral pagination details exposed to devtools. */
export interface InspectedPagination {
  strategy: 'offset' | 'cursor'
  realtime: 'manual' | 'merge-or-reconcile' | 'reconcile'
  pageSize: number
  includeTotal: boolean
  loadedPages: number
  hasMore: boolean
  isLoadingMore: boolean
  total?: number
}

export interface PaginatedRootSource extends RootSource {
  loadMore(graph?: QueryGraphRef): void
  pagination(): RelationalPaginationState
  inspectPagination(): InspectedPagination
}

const EMPTY_ROWS: unknown[] = []
const LOADING_ROOT: RootSnapshot = {
  phase: 'loading',
  rows: EMPTY_ROWS,
  isFetching: true,
  error: null,
}

type RootQueryRef<TMeta extends Record<string, unknown>> = Pick<
  QueryRef<unknown, unknown, TMeta>,
  | 'getPage'
  | 'getRows'
  | 'getSnapshot'
  | 'subscribe'
  | 'ensureFresh'
  | 'refetch'
  | 'reconcile'
  | 'hash'
>

/**
 * Store listeners fire only on changes. Seed from the current state as well so a
 * query already warmed by another consumer does not look cold until its SWR fetch
 * settles.
 */
export function subscribeAndSeed<TMeta extends Record<string, unknown>>(
  queryRef: RootQueryRef<TMeta>,
  onSuccess: (data: unknown[]) => void,
  onChange: () => void,
  options: QueryExecutionOptions,
): () => void {
  const unsub = queryRef.subscribe(state => {
    if (state.status === 'success') onSuccess(queryRef.getRows())
    onChange()
  }, options)
  const initial = queryRef.getSnapshot()
  if (initial?.status === 'success') onSuccess(queryRef.getRows())
  return unsub
}

/** Root backed by one find or get query. */
export class SingleQueryRoot<TMeta extends Record<string, unknown>> implements RootSource {
  #queryRef: RootQueryRef<TMeta>
  #unsub: () => void

  constructor({
    queryRef,
    onRows,
    onChange,
    staleTime = 0,
    graph,
    holdsRetry,
  }: {
    queryRef: RootQueryRef<TMeta>
    onRows: (rows: unknown[]) => void
    onChange: () => void
    staleTime?: number
    graph?: QueryGraphRef
    holdsRetry: () => boolean
  }) {
    this.#queryRef = queryRef
    this.#unsub = subscribeAndSeed(queryRef, onRows, onChange, { staleTime, graph, holdsRetry })
  }

  snapshot(): RootSnapshot {
    const state = this.#queryRef.getSnapshot()
    if (!state || state.status === 'loading') return LOADING_ROOT
    if (state.status === 'error') {
      return { phase: 'error', rows: EMPTY_ROWS, isFetching: false, error: state.error }
    }
    return {
      phase: 'ready',
      rows: this.#queryRef.getRows(),
      isFetching: state.isFetching,
      error: state.error,
    }
  }

  metadata(): RootMetadata {
    const { continuation, total, sentAt, removedSlots } = this.#queryRef.getPage()
    return {
      continuation,
      total,
      ...(sentAt === undefined ? {} : { sentAt }),
      ...(removedSlots ? { removedSlots } : {}),
    }
  }

  ensureFresh(staleTime?: number, graph?: QueryGraphRef, fetchedAfter?: number): void {
    this.#queryRef.ensureFresh({ staleTime, graph, fetchedAfter })
  }

  setStaleTime(_staleTime: number): void {}

  refetch(graph?: QueryGraphRef): void {
    this.#queryRef.refetch({ graph })
  }

  reconcile(): void {
    this.#queryRef.reconcile()
  }

  teardown(): void {
    this.#unsub()
  }

  queryIds(): string[] {
    return [this.#queryRef.hash()]
  }
}

interface PagedPage<TMeta extends Record<string, unknown>> {
  index: number
  ref: QueryRef<unknown[], unknown, TMeta>
  unsubscribe: () => void
  onLoadMoreError: ((error: Error) => void) | undefined
}

type SequentialReconcileState =
  | { phase: 'idle' }
  | {
      phase: 'running'
      targetPages: number
      rows: unknown[]
    }
  | {
      phase: 'failed'
      targetPages: number
      rows: unknown[]
    }

/**
 * Root backed by an accumulating sequence of pages. Offset pages are independent.
 * Native continuation pages are sequential: page zero is the QueryStore lifecycle
 * sentinel, and a background fetch there rebuilds the loaded prefix before exposing
 * any of it.
 */
export class PagedQueryRoot<
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> implements PaginatedRootSource {
  #makePageRef: (
    pageIndex: number,
    after?: PageCursor,
    chainRun?: number,
  ) => QueryRef<unknown[], unknown, TMeta>
  #onRows: (rows: unknown[]) => void
  #onChange: () => void
  #pageSize: number
  #includeTotal: boolean
  #sequential: boolean
  #realtime: InspectedPagination['realtime']

  #pages: Array<PagedPage<TMeta>> = []
  #staleTime = 0
  #isLoadingMore = false
  #loadMoreError: Error | null = null
  #hasMoreSticky = true
  #lastPageDataRefs: unknown[] = []
  #lastAllPagesData: unknown[] = []
  #reconcile: SequentialReconcileState = { phase: 'idle' }
  #lastPagination: RelationalPaginationState | null = null
  #holdsRetry: () => boolean
  #cursorEventUnsub: (() => void) | null = null
  #cursorInvalidationUnsub: (() => void) | null = null
  #cursorReconnectUnsub: (() => void) | null = null
  #removalUnsub?: () => void
  #projectedTotal?: PageTotal
  // Keep rows, total and continuation together while pages refill independently.
  #retained: { rows: unknown[]; continuation: PageContinuation; removedAt: number } | undefined

  constructor({
    pageSize,
    includeTotal,
    sequential,
    makePageRef,
    onRows,
    onChange,
    cursorRealtime,
    subscribeToRemovals,
    realtime,
    staleTime = 0,
    graph,
    holdsRetry,
  }: {
    pageSize: number
    includeTotal: boolean
    sequential: boolean
    /**
     * `after` is the native cursor for sequential pages, the row offset for offset pages.
     * `chainRun` names the page-zero response a follow-up cursor page descends from.
     */
    makePageRef: (
      pageIndex: number,
      after?: PageCursor,
      chainRun?: number,
    ) => QueryRef<unknown[], unknown, TMeta>
    onRows: (rows: unknown[]) => void
    onChange: () => void
    subscribeToRemovals?: (fn: PageRemovalListener) => () => void
    cursorRealtime?: {
      subscribe(fn: (event: ProcessedCacheEvent) => void): () => void
      subscribeToInvalidations(fn: () => void): () => void
      canKeepPrefix(event: ProcessedCacheEvent): boolean
    }
    realtime: InspectedPagination['realtime']
    staleTime?: number
    graph?: QueryGraphRef
    holdsRetry: () => boolean
  }) {
    this.#pageSize = pageSize
    this.#includeTotal = includeTotal
    this.#sequential = sequential
    this.#realtime = realtime
    this.#makePageRef = makePageRef
    this.#onRows = onRows
    this.#onChange = onChange
    this.#staleTime = staleTime
    this.#holdsRetry = holdsRetry
    if (subscribeToRemovals && includeTotal) this.#projectedTotal = new PageTotal()
    this.#setupPage(0, undefined, undefined, graph)
    if (subscribeToRemovals)
      this.#removalUnsub = subscribeToRemovals((removedKey, removedAt) => {
        const previous = this.#allPagesData()
        const rows = previous.filter(row => {
          const key = removedKey(row)
          if (key === undefined) return true
          this.#projectedTotal?.remove(key, removedAt)
          return false
        })
        if (rows.length === previous.length) return
        this.#retained = { rows, removedAt, continuation: this.metadata().continuation }
        return this.#pages[0]?.ref.hash()
      })
    if (cursorRealtime) {
      this.#cursorReconnectUnsub = this.#pages[0]?.ref.registerReconnectReconciliation() ?? null
      this.#cursorEventUnsub = cursorRealtime.subscribe(event => {
        if (cursorRealtime.canKeepPrefix(event)) {
          // A page request already in flight, a first fetch as much as a refetch, may
          // have read its rows before this event, and its response replaces the page,
          // so fetch again once it lands. A row shown on a settled page is the one case
          // that response cannot carry; a row on no page yet may be arriving in it.
          let fetching = false
          let onSettledPage = false
          for (const page of this.#pages) {
            const state = page.ref.getSnapshot()
            const rows = page.ref.getRows()
            page.ref.applyVisibleEvent(event)
            if (state?.isFetching) {
              fetching = true
            } else if (page.ref.getRows() !== rows) {
              onSettledPage = true
            }
          }
          if (
            fetching &&
            !onSettledPage &&
            !(event.mode === 'server' && event.source === 'fetch')
          ) {
            this.#pages[0]?.ref.reconcile()
          }
        } else if (event.mode === 'server') {
          this.#pages[0]?.ref.reconcile()
        }
      })
      this.#cursorInvalidationUnsub = cursorRealtime.subscribeToInvalidations(() => {
        this.#pages[0]?.ref.reconcile()
      })
    }
  }

  #setupPage(
    pageIndex: number,
    settle?: { onError: (error: Error) => void },
    after?: PageCursor,
    graph?: QueryGraphRef,
  ): void {
    // A follow-up cursor page is a query of the chain its page zero started, so a
    // response from before a rebuild can only land in a query no chain reads any more.
    const chainRun =
      this.#sequential && pageIndex > 0 ? this.#pages[0]!.ref.fetchedRevision() : undefined
    const queryRef = this.#makePageRef(pageIndex, after, chainRun)
    // A cached page fetched before the page it follows is shown and revalidated.
    const previousPage = this.#pages.at(-1)
    const continuesChain =
      !previousPage || queryRef.fetchedRevision() > previousPage.ref.fetchedRevision()
    const page: PagedPage<TMeta> = {
      index: pageIndex,
      ref: queryRef,
      unsubscribe: () => {},
      onLoadMoreError: settle?.onError,
    }
    this.#pages.push(page)

    const unsubscribe = queryRef.subscribe(
      state => {
        this.#onPageState(page, state)
        this.#onChange()
      },
      {
        staleTime: continuesChain ? this.#staleTime : 0,
        graph,
        holdsRetry: this.#holdsRetry,
      },
    )
    page.unsubscribe = () => {
      unsubscribe()
      // A chain page let go mid-request takes that response with it: nothing may read
      // its chain any more, and its rows would commit over newer ones.
      if (chainRun !== undefined) queryRef.discardInFlight()
    }
    this.#onPageState(page, queryRef.getSnapshot())
  }

  #onPageState(page: PagedPage<TMeta>, state: QueryState<unknown[], TMeta> | undefined): void {
    if (
      this.#sequential &&
      page.index === 0 &&
      state?.isFetching &&
      (this.#pages.length > 1 || this.#reconcile.phase === 'failed')
    ) {
      this.#beginReconcile()
    }

    if (!state) return
    const terminalError = state.error && !state.isFetching ? state.error : null

    if (terminalError) {
      if (page.onLoadMoreError) {
        const onError = page.onLoadMoreError
        page.onLoadMoreError = undefined
        onError(terminalError)
        // Re-sync relation queries after popping a failed follow-up page whose
        // cached rows may have already been exposed on attach.
        this.#publishPages()
        return
      }
      if (this.#reconcile.phase === 'running') {
        this.#abortReconcile(terminalError)
        return
      }
    }

    if (state.status !== 'success') return
    this.#projectedTotal?.replay(page.ref.getPage().removedSlots)

    if (!terminalError) {
      if (page.onLoadMoreError && !state.isFetching) {
        page.onLoadMoreError = undefined
        this.#isLoadingMore = false
        this.#loadMoreError = null
        this.#hasMoreSticky = page.ref.getPage().continuation.kind !== 'done'
      } else if (!this.#isLoadingMore && !state.isFetching && page === this.#pages.at(-1)) {
        // Only the last page knows whether the chain continues; an earlier
        // page settling (say, after a local realtime merge) always has a cursor.
        this.#hasMoreSticky = page.ref.getPage().continuation.kind !== 'done'
      }
    }

    this.#publishPages()
    if (
      !terminalError &&
      !state.isFetching &&
      this.#reconcile.phase === 'running' &&
      page.index === this.#pages.length - 1
    ) {
      this.#advanceReconcile(page.index)
    }
  }

  loadMore(graph?: QueryGraphRef): void {
    if (
      this.#reconcile.phase === 'idle' &&
      (this.#retained || this.#pages.some(page => page.ref.getPage().removedSlots !== undefined))
    ) {
      // An offset based on a short page would skip a survivor. Repair the
      // loaded pages before using their continuations again.
      for (const page of this.#pages) page.ref.refetch({ graph })
      return
    }
    if (this.#reconcile.phase === 'failed') {
      // Retry the failed rebuild: page zero fetching restarts it at the depth
      // it was rebuilding.
      this.#pages[0]?.ref.refetch({ graph })
      return
    }
    if (this.#reconcile.phase !== 'idle') return
    if (this.#isLoadingMore || !this.#hasMoreSticky || this.#pages.length === 0) return

    const firstPageState = this.#pages[0]?.ref.getSnapshot()
    if (!firstPageState || firstPageState.status !== 'success') return

    const previousPage = this.#pages.at(-1)!
    const previousPageState = previousPage.ref.getSnapshot()
    if (!previousPageState || previousPageState.status !== 'success') return
    // A refetching last page is about to replace the cursor the next page would
    // continue from, the same as a rebuild in progress.
    if (this.#sequential && previousPageState.isFetching) return
    const continuation = previousPage.ref.getPage().continuation
    if (continuation.kind === 'done') return
    // Offset pages start where the previous page ended — the server may serve
    // fewer rows per page than pageSize when it caps $limit.
    const after = continuation.kind === 'cursor' ? continuation.cursor : continuation.offset

    this.#isLoadingMore = true
    this.#loadMoreError = null
    this.#setupPage(
      this.#pages.length,
      {
        onError: error => {
          this.#isLoadingMore = false
          this.#loadMoreError = error
          this.#hasMoreSticky = true
          const failed = this.#pages.pop()
          failed?.unsubscribe()
        },
      },
      after,
      graph,
    )
    this.#onChange()
  }

  snapshot(): RootSnapshot {
    if (this.#pages.length === 0) return LOADING_ROOT

    const pageStates: QueryState<unknown, TMeta>[] = []
    for (const page of this.#pages) {
      const state = page.ref.getSnapshot()
      if (!state) return LOADING_ROOT
      pageStates.push(state)
    }
    for (let index = 0; index < pageStates.length; index++) {
      const state = pageStates[index]!
      if (state.status === 'error') {
        return { phase: 'error', rows: EMPTY_ROWS, isFetching: false, error: state.error }
      }
    }
    if (pageStates[0]!.status === 'loading') return LOADING_ROOT

    let error: Error | null = null
    for (let index = 0; index < pageStates.length; index++) {
      if (pageStates[index]!.error) {
        error = pageStates[index]!.error
        break
      }
    }

    return {
      phase: 'ready',
      rows: this.#allPagesData(),
      isFetching: pageStates.some(state => state.isFetching),
      error,
    }
  }

  metadata(): RootMetadata {
    if (this.#retained)
      return { continuation: this.#retained.continuation, total: this.#computeTotal() }
    // A pending loadMore has no continuation yet. The previous page
    // still describes the prefix the reader can see and retry.
    const tail = this.#pages.at(-1)
    const last = tail?.ref.getSnapshot()?.status === 'success' ? tail : this.#pages.at(-2)
    return {
      continuation: last?.ref.getPage().continuation ?? { kind: 'done' },
      total: this.#computeTotal(),
    }
  }

  ensureFresh(staleTime?: number, graph?: QueryGraphRef, fetchedAfter?: number): void {
    if (this.#sequential) {
      this.#pages[0]?.ref.ensureFresh({ staleTime, graph, fetchedAfter })
      return
    }
    for (const page of this.#pages) page.ref.ensureFresh({ staleTime, graph, fetchedAfter })
  }

  setStaleTime(staleTime: number): void {
    this.#staleTime = staleTime
  }

  pagination(): RelationalPaginationState {
    const hasMore = this.#retained
      ? this.#retained.continuation.kind !== 'done'
      : this.#hasMoreSticky
    const isLoadingMore = this.#isLoadingMore
    const loadMoreError = this.#loadMoreError
    const total = this.#computeTotal()
    const previous = this.#lastPagination
    if (
      previous &&
      previous.hasMore === hasMore &&
      previous.isLoadingMore === isLoadingMore &&
      previous.loadMoreError === loadMoreError &&
      previous.total === total
    ) {
      return previous
    }
    const next = { hasMore, isLoadingMore, loadMoreError, total }
    this.#lastPagination = next
    return next
  }

  inspectPagination(): InspectedPagination {
    const { hasMore, isLoadingMore, total } = this.pagination()
    return {
      strategy: this.#sequential ? 'cursor' : 'offset',
      realtime: this.#realtime,
      pageSize: this.#pageSize,
      includeTotal: this.#includeTotal,
      loadedPages: this.#pages.length,
      hasMore,
      isLoadingMore,
      ...(total !== undefined ? { total } : {}),
    }
  }

  /** Manual refetch deliberately resets the cursor chain to page zero. */
  refetch(graph?: QueryGraphRef): void {
    this.#reconcile = { phase: 'idle' }
    this.#dropFollowupPages()
    this.#hasMoreSticky = true
    this.#isLoadingMore = false
    this.#loadMoreError = null
    this.#pages[0]?.ref.refetch({ graph })
    this.#onChange()
  }

  /**
   * Keep the loaded pages: offset pages reconcile independently, and a sequential
   * chain rebuilds its loaded prefix once page zero starts fetching.
   */
  reconcile(): void {
    for (const page of this.#sequential ? this.#pages.slice(0, 1) : this.#pages) {
      page.ref.reconcile()
    }
  }

  teardown(): void {
    this.#removalUnsub?.()
    this.#retained = undefined
    this.#cursorEventUnsub?.()
    this.#cursorEventUnsub = null
    this.#cursorInvalidationUnsub?.()
    this.#cursorInvalidationUnsub = null
    this.#cursorReconnectUnsub?.()
    this.#cursorReconnectUnsub = null
    for (const page of this.#pages) page.unsubscribe()
    this.#pages.length = 0
    this.#reconcile = { phase: 'idle' }
  }

  queryIds(): string[] {
    return this.#pages.map(page => page.ref.details().queryId)
  }

  #computeTotal(): number | undefined {
    if (!this.#includeTotal) return undefined
    if (this.#projectedTotal) return this.#projectedTotal.value
    return this.#pages[0]?.ref.getPage().total
  }

  #beginReconcile(): void {
    const current = this.#reconcile
    const targetPages = current.phase === 'idle' ? this.#pages.length : current.targetPages
    if (targetPages <= 1 && current.phase === 'idle') return
    const rows = current.phase === 'idle' ? this.#allPagesData() : current.rows
    this.#dropFollowupPages()
    this.#reconcile = {
      phase: 'running',
      targetPages,
      rows,
    }
    this.#hasMoreSticky = true
    this.#isLoadingMore = false
    this.#loadMoreError = null
    this.#onChange()
  }

  #advanceReconcile(pageIndex: number): void {
    const current = this.#reconcile
    if (current.phase !== 'running') return

    const continuation = this.#pages[pageIndex]!.ref.getPage().continuation
    if (pageIndex + 1 < current.targetPages && continuation.kind === 'cursor') {
      this.#setupPage(pageIndex + 1, undefined, continuation.cursor)
      return
    }

    this.#reconcile = { phase: 'idle' }
    this.#hasMoreSticky = continuation.kind !== 'done'
    this.#publishPages()
    this.#onChange()
  }

  #abortReconcile(error: Error): void {
    const current = this.#reconcile
    if (current.phase !== 'running') return
    this.#reconcile = {
      phase: 'failed',
      targetPages: current.targetPages,
      rows: current.rows,
    }
    // Surface the failure where callers already offer a retry; loadMore()
    // restarts the rebuild. Drop the failed follow-up page so preserved
    // #reconcile.rows stay visible instead of short-circuiting to root error.
    this.#dropFollowupPages()
    this.#loadMoreError = error
    this.#onChange()
  }

  #dropFollowupPages(): void {
    for (let index = 1; index < this.#pages.length; index++) {
      this.#pages[index]!.unsubscribe()
    }
    this.#pages.length = Math.min(1, this.#pages.length)
  }

  #publishPages(): void {
    const retained = this.#retained
    if (
      retained &&
      this.#reconcile.phase === 'idle' &&
      this.#pages.every(page => (page.ref.getPage().sentAt ?? 0) > retained.removedAt)
    )
      this.#retained = undefined
    if (this.#projectedTotal && !this.#retained) {
      const first = this.#pages[0]?.ref.getPage()
      if (first) this.#projectedTotal.report(reportedPageTotal(first), first.sentAt)
    }
    this.#onRows(this.#allPagesData())
  }

  /** Concatenate all settled pages, preserving identity until a page ref changes. */
  #allPagesData(): unknown[] {
    if (this.#retained) return this.#retained.rows
    if (this.#reconcile.phase !== 'idle') return this.#reconcile.rows

    const refs: unknown[] = []
    for (const page of this.#pages) {
      const state = page.ref.getSnapshot()
      refs.push(state?.status === 'success' && Array.isArray(state.data) ? state.data : null)
    }
    let unchanged = refs.length === this.#lastPageDataRefs.length
    if (unchanged) {
      for (let index = 0; index < refs.length; index++) {
        if (refs[index] !== this.#lastPageDataRefs[index]) {
          unchanged = false
          break
        }
      }
    }
    if (unchanged) return this.#lastAllPagesData

    const all: unknown[] = []
    for (const ref of refs) {
      if (Array.isArray(ref)) all.push(...ref)
    }
    this.#lastPageDataRefs = refs
    this.#lastAllPagesData = all
    return all
  }
}
