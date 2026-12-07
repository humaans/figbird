import { QueryLifetime } from './queryLifetime.js'
import { RenderRead } from './renderReadLease.js'
import { hashObject } from './hash.js'
import type { QueryAST } from './queryBuilder.js'
import { RelationalQueryRef, type RelationalQueryHost } from './relationalQuery.js'
import type { AnySchema, Schema } from './schema.js'
import { resolveServicePath } from './schema.js'
import { validateStaleTime } from './staleTime.js'
import {
  CursorWindowPager,
  OffsetWindowPager,
  type PagerPage,
  type PagerSuccessEffect,
  type PagerView,
  type WindowPager,
} from './windowQueryPager.js'

export interface WindowRange {
  /** First requested row index. */
  start: number
  /** First row index after the requested range. */
  end: number
}

export interface WindowQueryConfig {
  pageSize: number
  preloadPages: number
  maxPages: number
}

export function normalizeWindowConfig({
  pageSize,
  preloadPages = 1,
  maxPages = 5,
}: {
  pageSize: number
  preloadPages?: number
  maxPages?: number
}): WindowQueryConfig {
  if (!Number.isInteger(pageSize) || pageSize <= 0) {
    throw new Error(`useWindowQuery(): pageSize must be a positive integer, got ${pageSize}`)
  }
  if (!Number.isInteger(preloadPages) || preloadPages < 0) {
    throw new Error(
      `useWindowQuery(): preloadPages must be a non-negative integer, got ${preloadPages}`,
    )
  }
  if (!Number.isInteger(maxPages) || maxPages <= 0) {
    throw new Error(`useWindowQuery(): maxPages must be a positive integer, got ${maxPages}`)
  }
  return { pageSize, preloadPages, maxPages }
}

export type WindowQueryState<T> =
  | {
      status: 'loading'
      data: ReadonlyMap<number, T>
      total: number | undefined
      error: null
      isFetching: true
    }
  | {
      status: 'success'
      data: ReadonlyMap<number, T>
      total: number | undefined
      error: Error | null
      isFetching: boolean
    }
  | {
      status: 'error'
      data: ReadonlyMap<number, T>
      total: number | undefined
      error: Error
      isFetching: false
    }

interface WindowSubscriber<T> {
  range: WindowRange
  staleTime: number
  listener: (state: WindowQueryState<T>) => void
}

interface WindowColdRead {
  range: WindowRange
  staleTime: number
}

interface WindowPage<T, S extends Schema, TParams, TMeta extends Record<string, unknown>, TQuery> {
  start: number
  ref: RelationalQueryRef<T[], S, TParams, TMeta, TQuery>
  unsubscribe: () => void
  staleTime: number
  lastUsed: number
  /** Set when the page loaded but broke the pagination protocol. */
  failure: Error | undefined
  /** Served from a cache entry the rebuilt chain can't trust; refetching. */
  revalidating: boolean
}

interface WindowQueryOptions {
  defaultStaleTime?: number
  onEvict?: () => void
  onIdle?: () => void
  onLeaseExpired?: () => void
}

interface FailedReadRetry {
  range: WindowRange
  armed: boolean
  generation: number
}

const EMPTY_DATA: ReadonlyMap<number, never> = new Map<number, never>()
const MAX_SETTLED_COLD_READS = 20

function normalizeRange(range: WindowRange): WindowRange {
  if (!Number.isInteger(range.start) || range.start < 0) {
    throw new Error(
      `useWindowQuery(): range.start must be a non-negative integer, got ${range.start}`,
    )
  }
  if (!Number.isInteger(range.end) || range.end < range.start) {
    throw new Error(
      `useWindowQuery(): range.end must be an integer greater than or equal to range.start, got ${range.end}`,
    )
  }
  // An empty viewport still needs one row request to discover the server total.
  return range.end === range.start ? { start: range.start, end: range.start + 1 } : range
}

function rangeKey(range: WindowRange): string {
  return `${range.start}:${range.end}`
}

/**
 * Shared lifecycle for a viewport-indexed relational query. Pagination-specific
 * addressing and readiness live behind WindowPager; this class owns readers,
 * relational page refs, render-phase cold reads, and bounded retention.
 */
export class WindowQueryRef<
  T,
  S extends Schema = AnySchema,
  TParams = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
  TQuery = Record<string, unknown>,
> {
  #host: RelationalQueryHost<TParams, TMeta, TQuery>
  #ast: QueryAST
  #schema: S
  #config: WindowQueryConfig
  #pager: WindowPager
  #key: string
  #name: string | undefined
  #defaultStaleTime: number
  #onEvict: (() => void) | null
  #onIdle: (() => void) | null
  #onLeaseExpired: (() => void) | null

  #pages = new Map<number, WindowPage<T, S, TParams, TMeta, TQuery>>()
  #lifetime = new QueryLifetime<
    (state: WindowQueryState<T>) => void,
    WindowSubscriber<T>,
    WindowColdRead
  >()
  readonly #renderRead: RenderRead
  #failedReadRetries = new Map<string, FailedReadRetry>()
  // Cold reads whose failure has not been thrown to a boundary, by range key.
  #unthrownFailures = new Map<string, number>()
  #syncScheduled = false
  #notifyScheduled = false
  #hasUnclaimedColdRead = false
  #cleanupFromOwnerUnmount = false
  #clock = 0
  #version = 0
  #pagerEpoch = 0
  #data: ReadonlyMap<number, T> = EMPTY_DATA
  #total: number | undefined
  // Set while a cursor chain rebuild replaces retired pages: their rows by index,
  // shown until the rebuild settles. Pages the rebuild creates must not trust the
  // query cache, which still holds rows fetched along the old chain.
  #retired: Map<number, T> | null = null
  #snapshotCache = new Map<string, { version: number; state: WindowQueryState<T> }>()
  readonly #pagerView: PagerView

  constructor(
    host: RelationalQueryHost<TParams, TMeta, TQuery>,
    ast: QueryAST,
    schema: S,
    config: WindowQueryConfig,
    options?: WindowQueryOptions,
  ) {
    config = normalizeWindowConfig(config)
    this.#host = host
    this.#ast = ast
    this.#schema = schema
    this.#config = config
    this.#key = `wq/${hashObject({ ast, config })}`
    this.#defaultStaleTime = options?.defaultStaleTime ?? 0
    this.#onEvict = options?.onEvict ?? null
    this.#onIdle = options?.onIdle ?? null
    this.#onLeaseExpired = options?.onLeaseExpired ?? null
    this.#renderRead = new RenderRead(host.clock)

    const getTotal = () => this.#total
    this.#pagerView = {
      get total() {
        return getTotal()
      },
      page: (start: number) => this.#pagerPage(start),
      pages: () => Array.from(this.#pages.keys(), start => this.#pagerPage(start)!),
    }

    const serviceName = resolveServicePath(schema, ast.service)
    const pagerConfig = {
      pageSize: config.pageSize,
      serviceName,
      ast,
    }
    const pageSource = host.adapter.pageSource?.(serviceName)
    this.#pager = pageSource
      ? new CursorWindowPager(pagerConfig, pageSource.cursorStability)
      : new OffsetWindowPager(pagerConfig)
  }

  hash(): string {
    return this.#key
  }

  setDisplayName(name: string | undefined): void {
    if (name && !this.#name) this.#name = name
  }

  /** @internal Seed a Suspense render using that reader's range and freshness policy. */
  prepareRead(rangeInput: WindowRange, staleTime?: number): void {
    const range = normalizeRange(rangeInput)
    const resolvedStaleTime = this.#resolveStaleTime(staleTime)
    const key = rangeKey(range)
    if (this.#lifetime.reads.has(key)) return
    if (this.getSnapshot(range).status !== 'loading') return
    // Mark rejections observed: if the page is synchronously errored or the render
    // aborts before suspensePromise() is called, this must not emit unhandledRejection.
    void this.#startColdRead(key, range, resolvedStaleTime).catch(() => {})
  }

  subscribe(
    listener: (state: WindowQueryState<T>) => void,
    options: { range: WindowRange; staleTime?: number },
  ): () => void {
    const range = normalizeRange(options.range)
    const staleTime = this.#resolveStaleTime(options.staleTime)
    const wasUnowned = this.#lifetime.owners.size === 0
    const hadPagesBefore = this.#pages.size > 0
    const hadUnclaimedColdRead = this.#hasUnclaimedColdRead
    this.#hasUnclaimedColdRead = false
    this.#cleanupFromOwnerUnmount = false
    this.#lifetime.acquire(listener, {
      listener,
      range,
      staleTime,
    })
    const claim = this.#renderRead.claim(staleTime)
    const key = rangeKey(range)
    const coldRead = this.#lifetime.reads.get(key)
    if (coldRead?.status === 'settled') {
      this.#releaseColdRead(key)
    }
    const adoptingColdError = wasUnowned && this.getSnapshot(range).status === 'error'
    this.#syncPages({
      // Only re-check freshness when an unowned cold read expired past COLD_START_ADOPTION_MS;
      // synchronous owner handoffs (range scroll or StrictMode resubscribe) keep retained pages.
      forceFreshnessCheck:
        (wasUnowned && hadPagesBefore && hadUnclaimedColdRead && claim === null) ||
        adoptingColdError,
      fetchedAfter: claim?.kind === 'check' ? claim.fetchedAfter : undefined,
    })

    return () => {
      this.#lifetime.release(listener)
      this.#scheduleSync()
      if (this.#lifetime.owners.size === 0) this.#scheduleCleanup(true)
    }
  }

  getSnapshot(rangeInput: WindowRange): WindowQueryState<T> {
    const range = normalizeRange(rangeInput)
    const key = rangeKey(range)
    const cached = this.#snapshotCache.get(key)
    if (cached?.version === this.#version) return cached.state

    const required = this.#pager.requiredStarts(range, this.#pagerView).flatMap(start => {
      const page = this.#pages.get(start)
      return page ? [page] : []
    })
    const missing =
      !this.#pager.rangeReady(range, this.#pagerView) && !this.#retiredRowsCover(range)
    let isFetching = false
    let coldError: Error | null = null
    let backgroundError: Error | null = null
    for (const page of required) {
      const state = page.ref.getSnapshot()
      if (state.isFetching) isFetching = true
      if (state.status === 'error') coldError ??= state.error
      if (state.status === 'success') {
        coldError ??= page.failure ?? null
        backgroundError ??= state.error
      }
    }
    for (const start of this.#pager.fetchingStarts(
      range,
      this.#config.preloadPages,
      this.#pagerView,
    )) {
      if (this.#pages.get(start)?.ref.getSnapshot().isFetching) isFetching = true
    }

    let state: WindowQueryState<T>
    if (coldError) {
      state = {
        status: 'error',
        data: this.#data,
        total: this.#total,
        error: coldError,
        isFetching: false,
      }
    } else if (missing) {
      state = {
        status: 'loading',
        data: this.#data,
        total: this.#total,
        error: null,
        isFetching: true,
      }
    } else {
      state = {
        status: 'success',
        data: this.#data,
        total: this.#total,
        error: backgroundError,
        isFetching,
      }
    }
    this.#snapshotCache.set(key, { version: this.#version, state })
    return state
  }

  refetch(): void {
    this.#failedReadRetries.clear()
    this.#unthrownFailures.clear()
    for (const page of this.#pages.values()) {
      if (page.failure) {
        page.failure = undefined
        page.revalidating = true
      }
      page.ref.refetch()
    }
    this.#version += 1
    this.#snapshotCache.clear()
  }

  suspensePromise(rangeInput: WindowRange, staleTime?: number): Promise<void> {
    const range = normalizeRange(rangeInput)
    const state = this.getSnapshot(range)
    if (state.status === 'success') return Promise.resolve()
    if (state.status === 'error') return Promise.reject(state.error)

    const key = rangeKey(range)
    const resolvedStaleTime = this.#resolveStaleTime(staleTime)
    // A cold refetch needs a pending promise rather than an earlier settled read.
    if (this.#lifetime.reads.get(key)?.status === 'settled') {
      this.#lifetime.releaseRead(key)
    }
    return this.#startColdRead(key, range, resolvedStaleTime)
  }

  retryColdStart(rangeInput: WindowRange): boolean {
    const range = normalizeRange(rangeInput)
    const key = rangeKey(range)
    if (this.getSnapshot(range).status !== 'error' || !this.#consumeFailedReadRetry(key)) {
      return false
    }
    this.#lifetime.releaseRead(key)
    for (const start of this.#pager.requiredStarts(range, this.#pagerView)) {
      const page = this.#pages.get(start)
      if (!page) continue
      const state = page.ref.getSnapshot()
      if (state.status === 'error' || page.failure) {
        if (page.failure) {
          page.failure = undefined
          page.revalidating = true
        }
        page.ref.refetch()
      }
    }
    this.#rebuildData()
    this.#version += 1
    this.#snapshotCache.clear()
    this.#scheduleNotify()
    return true
  }

  releaseColdStart(rangeInput: WindowRange): void {
    const range = normalizeRange(rangeInput)
    const key = rangeKey(range)
    if (this.getSnapshot(range).status === 'error') {
      this.#failedReadObserved(key, range)
      return
    }
    this.#releaseColdRead(key)
  }

  /** @internal Protect uncommitted reads before budget-driven eviction. */
  retainRenderRead(onExpire: () => void): void {
    if (this.#lifetime.owners.size === 0) {
      this.#renderRead.retain(() => this.#handleLeaseExpired(onExpire))
    }
  }

  /** @internal Evicts an abandoned render-phase read under Figbird cache pressure. */
  canEvictAbandonedRead(): boolean {
    if (this.#lifetime.owners.size > 0 || this.#renderRead.active) return false
    return !this.#hasPendingColdReads()
  }

  evictAbandonedRead(): boolean {
    if (!this.canEvictAbandonedRead()) return false
    this.#cleanup()
    return true
  }

  #resolveStaleTime(staleTime: number | undefined): number {
    return staleTime === undefined
      ? this.#defaultStaleTime
      : validateStaleTime(staleTime, 'useWindowQuery(): staleTime')
  }

  #startColdRead(key: string, range: WindowRange, staleTime: number): Promise<void> {
    this.#failedReadRetries.delete(key)
    this.#unthrownFailures.delete(key)
    return this.#lifetime.read(key, { range, staleTime }, () => {
      if (this.#pages.size === 0) {
        const unowned = this.#lifetime.owners.size === 0
        if (unowned) this.#hasUnclaimedColdRead = true
        this.#renderRead.started(unowned, staleTime, this.#host.queryStore.fetchRevision)
      }
      this.#syncPages()
      this.#settleColdReads()
    })
  }

  #effectiveStaleTime(): number {
    let staleTime = Infinity
    let hasReader = false
    for (const owner of this.#lifetime.owners.values()) {
      staleTime = Math.min(staleTime, owner.staleTime)
      hasReader = true
    }
    for (const read of this.#lifetime.reads.values()) {
      if (read.status === 'pending') {
        staleTime = Math.min(staleTime, read.value.staleTime)
        hasReader = true
      }
    }
    // Once owners or pending reads exist, abandoned settled cold reads must not
    // clamp page freshness below the active readers' staleTime.
    if (!hasReader) {
      for (const read of this.#lifetime.reads.values()) {
        staleTime = Math.min(staleTime, read.value.staleTime)
        hasReader = true
      }
    }
    return hasReader ? staleTime : this.#defaultStaleTime
  }

  #desiredStarts(): Set<number> {
    const starts = new Set<number>()
    for (const subscriber of this.#lifetime.owners.values()) {
      for (const start of this.#pager.targetStarts(
        subscriber.range,
        this.#config.preloadPages,
        this.#total,
      )) {
        starts.add(start)
      }
    }
    for (const read of this.#lifetime.reads.values()) {
      for (const start of this.#pager.targetStarts(
        read.value.range,
        this.#config.preloadPages,
        this.#total,
      )) {
        starts.add(start)
      }
    }
    return starts
  }

  #syncPages(
    options: { forceFreshnessCheck?: boolean; fetchedAfter?: number | undefined } = {},
  ): void {
    const ensuredThisSync = new Set<number>()
    let desired = this.#desiredStarts()
    while (true) {
      const plan = this.#pager.planSync(desired, this.#pagerView)
      for (const start of plan.touch) this.#touchPage(start)
      let progressed = false
      for (const start of plan.ensure) {
        const isNew = !this.#pages.has(start)
        if (isNew && ensuredThisSync.has(start)) continue
        if (isNew) ensuredThisSync.add(start)
        if (this.#ensurePage(start)) {
          progressed = true
          // Re-plan immediately: synchronous settlement may have updated total,
          // server page cap, or cursor checkpoints, invalidating later starts in plan.ensure.
          break
        }
      }
      if (!progressed) break
      desired = this.#desiredStarts()
    }
    const rebuilt = this.#retired !== null && !this.#anyPageFetching()
    if (rebuilt) this.#retired = null
    this.#syncPageFreshness(options.forceFreshnessCheck, options.fetchedAfter)
    const evicted = this.#evictPages(this.#pager.protectedStarts(desired, this.#pagerView))
    if (evicted || rebuilt) {
      this.#rebuildData()
      this.#version += 1
      this.#snapshotCache.clear()
      if (evicted) this.#pruneRecoveredFailedReadRetries()
      this.#scheduleNotify()
    }
  }

  #ensurePage(start: number): boolean {
    const existing = this.#pages.get(start)
    if (existing) {
      existing.lastUsed = ++this.#clock
      return false
    }

    const epochBefore = this.#pagerEpoch
    const ref = new RelationalQueryRef<T[], S, TParams, TMeta, TQuery>(
      this.#host,
      this.#ast,
      this.#schema,
      undefined,
      {
        defaultStaleTime: this.#defaultStaleTime,
        root: this.#pager.rootOverride(start),
      },
    )
    ref.setDisplayName(this.#name ? `${this.#name} [${start}]` : undefined)
    const staleTime = this.#effectiveStaleTime()
    const page: WindowPage<T, S, TParams, TMeta, TQuery> = {
      start,
      ref,
      unsubscribe: () => {},
      staleTime,
      lastUsed: ++this.#clock,
      failure: undefined,
      revalidating: false,
    }
    this.#pages.set(start, page)
    page.unsubscribe = ref.subscribe(() => this.#pageChanged(start), {
      staleTime,
    })
    if (this.#retired && ref.getSnapshot().status === 'success') {
      page.revalidating = true
      ref.refetch()
    }
    this.#pageChanged(start)
    if (this.#pagerEpoch !== epochBefore) return true
    const current = this.#pages.get(start)
    return (
      current === page &&
      !page.revalidating &&
      page.failure === undefined &&
      page.ref.getSnapshot().status === 'success'
    )
  }

  #pageChanged(start: number): void {
    const page = this.#pages.get(start)
    if (!page) return
    const state = page.ref.getSnapshot()
    const wasRevalidating = page.revalidating
    if (!state.isFetching) page.revalidating = false
    // A revalidating page's cached rows must not advance the chain or re-trigger protocol checks.
    if (state.status === 'success' && !page.revalidating) {
      if (state.error && wasRevalidating) {
        // Both chain-rebuild revalidations and protocol-error retries cannot trust
        // stale cached rows when the refetch fails; surface the failure directly.
        page.failure = state.error
      } else {
        const metadata = page.ref.rootMetadata()
        page.failure = undefined
        const effect = this.#pager.pageSucceeded(
          {
            start,
            rowCount: state.data.length,
            ids: state.data.map(item => this.#host.adapter.getId(item)),
            continuation: metadata.continuation,
            total: metadata.total,
          },
          this.#pagerView,
        )
        this.#applyPageSuccessEffect(start, effect)
      }
    }
    this.#rebuildData()
    this.#version += 1
    this.#snapshotCache.clear()
    this.#pruneRecoveredFailedReadRetries()
    this.#settleColdReads()
    this.#scheduleSync()
    this.#scheduleNotify()
  }

  #applyPageSuccessEffect(start: number, effect: PagerSuccessEffect): void {
    if (effect.retire) {
      for (const retiredStart of effect.retire) this.#retirePage(retiredStart)
      this.#pagerEpoch += 1
    }
    if (effect.drop) {
      for (const droppedStart of effect.drop) this.#dropPage(droppedStart)
      this.#pagerEpoch += 1
    }
    if (effect.updateTotal) {
      this.#total = effect.total
      this.#pagerEpoch += 1
    }
    if (effect.fail) {
      const page = this.#pages.get(start)
      if (page) page.failure = effect.fail
    }
  }

  #retirePage(start: number): void {
    const retired = (this.#retired ??= new Map())
    const state = this.#pages.get(start)?.ref.getSnapshot()
    if (state?.status === 'success') {
      state.data.forEach((item, index) => retired.set(start + index, item))
    }
    this.#dropPage(start)
  }

  #rebuildData(): void {
    const data = new Map<number, T>()
    for (const [index, item] of this.#retired ?? []) {
      if (index < (this.#total ?? Infinity)) data.set(index, item)
    }
    const pages = Array.from(this.#pages.values()).sort((a, b) => a.start - b.start)
    for (const page of pages) {
      if (page.failure || page.revalidating) continue
      const state = page.ref.getSnapshot()
      if (state.status !== 'success') continue
      state.data.forEach((item, index) => data.set(page.start + index, item))
    }
    this.#data = data
  }

  #settleColdReads(): void {
    let settled = false
    for (const [key, read] of this.#lifetime.reads) {
      if (read.status === 'settled') continue
      const state = this.getSnapshot(read.value.range)
      if (state.status === 'loading') continue
      this.#lifetime.settle(key, read.value, state.status === 'error' ? state.error : null)
      if (state.status === 'error') {
        this.#unthrownFailures.set(key, this.#host.queryStore.boundaryFailures.mark())
      }
      settled = true
    }
    if (settled) {
      if (this.#lifetime.owners.size === 0) {
        this.#renderRead.settled(this.#hasOnlyFailedColdReads())
      }
      // Settled render-phase reads stay warm independently of maxPages so
      // concurrent Suspense retries cannot evict one another. The separate cap
      // bounds abandoned renders until React commits and subscribes a reader.
      this.#lifetime.pruneSettledReads(MAX_SETTLED_COLD_READS)
      this.#onIdle?.()
    }
  }

  #syncPageFreshness(force = false, fetchedAfter?: number): void {
    // Do not downgrade page staleTime when the last owner just left before cleanup,
    // even if a leftover settled cold read is still in #lifetime.reads.
    if (this.#lifetime.owners.size === 0 && !this.#hasPendingColdReads()) return
    const staleTime = this.#effectiveStaleTime()
    let clearedFailure = false
    let refetchedError = false
    for (const page of this.#pages.values()) {
      if (!force && page.staleTime === staleTime) continue
      const pageState = page.ref.getSnapshot()
      if (force && (page.failure || pageState.status === 'error')) {
        if (page.failure) {
          page.failure = undefined
          page.revalidating = true
          clearedFailure = true
        }
        page.ref.refetch()
        refetchedError = true
      }
      const unsubscribe = page.ref.subscribe(() => this.#pageChanged(page.start), {
        staleTime,
        ...(fetchedAfter === undefined ? {} : { fetchedAfter }),
      })
      page.unsubscribe()
      page.unsubscribe = unsubscribe
      page.staleTime = staleTime
    }
    if (clearedFailure || refetchedError) {
      if (clearedFailure) this.#rebuildData()
      this.#version += 1
      this.#snapshotCache.clear()
    }
  }

  #pagerPage(start: number): PagerPage | undefined {
    const page = this.#pages.get(start)
    if (!page) return undefined
    const state = page.ref.getSnapshot()
    return {
      start,
      status: page.revalidating ? 'loading' : page.failure ? 'error' : state.status,
      rowCount:
        state.status === 'success' && !page.revalidating && !page.failure ? state.data.length : 0,
    }
  }

  #retiredRowsCover(range: WindowRange): boolean {
    if (!this.#retired) return false
    const end = Math.min(range.end, this.#total ?? range.end)
    for (let index = range.start; index < end; index++) {
      if (!this.#data.has(index)) return false
    }
    return true
  }

  #anyPageFetching(): boolean {
    for (const page of this.#pages.values()) {
      if (page.ref.getSnapshot().isFetching) return true
    }
    return false
  }

  #hasPendingColdReads(): boolean {
    for (const read of this.#lifetime.reads.values()) {
      if (read.status === 'pending') return true
    }
    return false
  }

  #hasOnlyFailedColdReads(): boolean {
    if (this.#lifetime.reads.size === 0 || this.#hasPendingColdReads()) return false
    for (const read of this.#lifetime.reads.values()) {
      if (this.getSnapshot(read.value.range).status !== 'error') return false
    }
    return true
  }

  #failedReadObserved(key: string, range: WindowRange): void {
    if (this.#unthrownFailures.delete(key)) this.#host.queryStore.boundaryFailures.thrown()
    if (this.#lifetime.owners.size > 0) {
      this.#armFailedReadRetry(key, range)
      this.#lifetime.releaseRead(key)
      this.#scheduleSync()
      return
    }
    // A reader in the same commit subscribes after this render, so look again after it.
    queueMicrotask(() => {
      if (this.getSnapshot(range).status !== 'error') return
      if (this.#lifetime.owners.size > 0) {
        this.#armFailedReadRetry(key, range)
        this.#lifetime.releaseRead(key)
        this.#scheduleSync()
      } else {
        this.#releaseColdRead(key)
        // If another cold read keeps this ref alive, arm retry so a boundary retry
        // on this range refetches in place instead of re-throwing the stale error.
        if (this.#lifetime.reads.size > 0) {
          this.#armFailedReadRetry(key, range)
          this.#scheduleSync()
        }
      }
    })
  }

  #armFailedReadRetry(key: string, range: WindowRange): void {
    const prev = this.#failedReadRetries.get(key)
    const generation = (prev?.generation ?? 0) + 1
    this.#failedReadRetries.set(key, { range, armed: false, generation })
    queueMicrotask(() => {
      const current = this.#failedReadRetries.get(key)
      if (current && current.generation === generation) current.armed = true
    })
  }

  #consumeFailedReadRetry(key: string): boolean {
    const mark = this.#unthrownFailures.get(key)
    const superseded =
      mark !== undefined && this.#host.queryStore.boundaryFailures.caughtSince(mark)
    if (!this.#failedReadRetries.get(key)?.armed && !superseded) return false
    this.#failedReadRetries.delete(key)
    this.#unthrownFailures.delete(key)
    return true
  }

  #pruneRecoveredFailedReadRetries(): void {
    if (this.#failedReadRetries.size === 0) return
    for (const [key, entry] of this.#failedReadRetries) {
      if (this.getSnapshot(entry.range).status !== 'error') {
        this.#failedReadRetries.delete(key)
      }
    }
  }

  #handleLeaseExpired(fallback: () => void): void {
    if (this.#lifetime.owners.size === 0 && this.#hasOnlyFailedColdReads()) {
      this.#cleanup()
      return
    }
    fallback()
  }

  #touchPage(start: number): void {
    const page = this.#pages.get(start)
    if (page) page.lastUsed = ++this.#clock
  }

  #evictPages(protectedStarts: ReadonlySet<number>): boolean {
    let evicted = false
    const retained = this.#pager.retainedPages(this.#config.maxPages)
    while (this.#pages.size > retained) {
      const candidates = Array.from(this.#pages.values())
        .filter(page => !protectedStarts.has(page.start))
        .sort((a, b) => a.lastUsed - b.lastUsed)
      const oldest = candidates[0]
      if (!oldest) break
      this.#dropPage(oldest.start)
      evicted = true
    }
    return evicted
  }

  #dropPage(start: number): void {
    const page = this.#pages.get(start)
    if (!page) return
    this.#pages.delete(start)
    page.unsubscribe()
  }

  #scheduleSync(): void {
    if (this.#syncScheduled) return
    this.#syncScheduled = true
    queueMicrotask(() => {
      this.#syncScheduled = false
      this.#syncPages()
    })
  }

  #scheduleNotify(): void {
    if (this.#notifyScheduled) return
    this.#notifyScheduled = true
    queueMicrotask(() => {
      this.#notifyScheduled = false
      for (const subscriber of this.#lifetime.owners.values()) {
        subscriber.listener(this.getSnapshot(subscriber.range))
      }
    })
  }

  #scheduleCleanup(fromOwnerUnmount = false): void {
    if (fromOwnerUnmount) this.#cleanupFromOwnerUnmount = true
    this.#lifetime.scheduleCleanup(
      () => {
        const unmounted = this.#cleanupFromOwnerUnmount
        this.#cleanupFromOwnerUnmount = false
        if (this.#hasPendingColdReads()) {
          this.#hasUnclaimedColdRead = true
          this.#renderRead.handoffToAwaitingRender(() =>
            this.#handleLeaseExpired(() => this.#onLeaseExpired?.()),
          )
          return false
        }
        // When the last owner unmounts, orphaned settled cold reads must not pin
        // subscriptions forever without an active render lease.
        return unmounted || this.#lifetime.reads.size === 0
      },
      () => this.#cleanup(),
    )
  }

  #releaseColdRead(key: string): void {
    if (!this.#lifetime.reads.has(key)) return
    this.#lifetime.releaseRead(key)
    this.#scheduleCleanup(false)
  }

  /** @internal Release readers and pending Suspense work when the instance closes. */
  dispose(): void {
    this.#lifetime.dispose()
    this.#cleanup()
  }

  #cleanup(): void {
    for (const page of this.#pages.values()) page.unsubscribe()
    this.#pages.clear()
    this.#pager.reset()
    this.#retired = null
    this.#data = EMPTY_DATA
    this.#total = undefined
    this.#snapshotCache.clear()
    this.#failedReadRetries.clear()
    this.#unthrownFailures.clear()
    this.#hasUnclaimedColdRead = false
    this.#cleanupFromOwnerUnmount = false
    this.#renderRead.reset()
    this.#lifetime.reset()
    this.#onEvict?.()
  }
}
