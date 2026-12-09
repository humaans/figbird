import { PageChainSlot } from './pageChain.js'
import { QueryLifetime } from './queryLifetime.js'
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
  /** Set when the page loaded but broke the pagination protocol or failed revalidation. */
  failure: Error | undefined
  /** Fetch-revision freshness guard for stale cache hits and stale in-flight requests. */
  slot: PageChainSlot
}

interface WindowQueryOptions {
  defaultStaleTime?: number
  onEvict?: () => void
  onIdle?: () => void
  onLeaseExpired?: () => void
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
  #lifetime: QueryLifetime<
    (state: WindowQueryState<T>) => void,
    WindowSubscriber<T>,
    WindowColdRead
  >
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
  // Where the cursor chain last changed: pages after `start` whose root was fetched at or
  // before `revision` (the store's fetch revision then) read the old chain and must be
  // revalidated before the rebuilt chain trusts them.
  #chainReset: { start: number; revision: number } | undefined
  #lastChainGeneration = 0
  // Root queries of retired pages that still had a request in flight. QueryStore stamps
  // fetchedRevision at commit, so such a request lands with a revision newer than the
  // reset even though it read the old chain; the next attach must revalidate it.
  #retiredInFlight = new Set<string>()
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
    this.#lifetime = new QueryLifetime(host.clock, host.queryStore.boundaryFailures)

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
    const claim = this.#lifetime.claimRenderRead(staleTime)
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
      if (page.slot.isPending || state.isFetching) isFetching = true
      if (page.slot.isPending) continue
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
      const page = this.#pages.get(start)
      if (page && (page.slot.isPending || page.ref.getSnapshot().isFetching)) isFetching = true
    }
    const sentinel =
      this.#pager.sentinelStart === undefined
        ? undefined
        : this.#pages.get(this.#pager.sentinelStart)
    if (sentinel && !sentinel.slot.isPending) {
      const state = sentinel.ref.getSnapshot()
      if (state.status === 'success') backgroundError ??= state.error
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
    this.#lifetime.clearFailedReadRetry()
    this.#lifetime.clearUnthrownFailure()
    const sentinel = this.#pager.sentinelStart
    for (const page of this.#pages.values()) {
      if (page.slot.phase === 'awaiting-stale-flight') continue
      const failed = page.failure !== undefined || page.ref.getSnapshot().status === 'error'
      // A chain rebuilds every page after its sentinel once the sentinel's refetch
      // lands, so only that and the pages showing an error are fetched here.
      if (sentinel !== undefined && page.start !== sentinel && !failed) continue
      if (page.failure) {
        page.failure = undefined
        page.slot.markRevalidating(page.ref.rootFetchedRevision())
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
    if (this.getSnapshot(range).status !== 'error' || !this.#lifetime.consumeFailedReadRetry(key)) {
      return false
    }
    for (const start of this.#pager.requiredStarts(range, this.#pagerView)) {
      const page = this.#pages.get(start)
      if (!page) continue
      const state = page.ref.getSnapshot()
      if (state.status === 'error' || page.failure) {
        if (page.failure) {
          page.failure = undefined
          page.slot.markRevalidating(page.ref.rootFetchedRevision())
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
      const meta: WindowColdRead = { range, staleTime: this.#defaultStaleTime }
      this.#lifetime.observeFailure(key, meta, {
        stillFailed: () => this.getSnapshot(range).status === 'error',
        onHeld: () => {
          this.#lifetime.releaseRead(key)
          this.#scheduleSync()
        },
        onUnowned: () => {
          this.#releaseColdRead(key)
          // If another cold read keeps this ref alive, arm retry so a boundary retry
          // on this range refetches in place instead of re-throwing the stale error.
          if (this.#lifetime.reads.size > 0) {
            this.#lifetime.armFailedReadRetry(key, meta)
            this.#scheduleSync()
          }
        },
      })
      return
    }
    this.#releaseColdRead(key)
  }

  /** @internal Protect uncommitted reads before budget-driven eviction. */
  retainRenderRead(onExpire: () => void): void {
    this.#lifetime.retainRenderRead(() => this.#handleLeaseExpired(onExpire))
  }

  /** Drop unowned failed reads when their render lease expires; otherwise defer to `fallback`. */
  #handleLeaseExpired(fallback: () => void): void {
    if (!this.#lifetime.owned && this.#hasOnlyFailedColdReads()) this.#cleanup()
    else fallback()
  }

  /** @internal Evicts an abandoned render-phase read under Figbird cache pressure. */
  canEvictAbandonedRead(): boolean {
    return this.#lifetime.canEvict()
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
    this.#lifetime.clearFailedReadRetry(key)
    this.#lifetime.clearUnthrownFailure(key)
    return this.#lifetime.read(key, { range, staleTime }, () => {
      if (this.#pages.size === 0) {
        const unowned = !this.#lifetime.owned
        if (unowned) this.#hasUnclaimedColdRead = true
        this.#lifetime.startRenderRead(unowned, staleTime, this.#host.queryStore.fetchRevision)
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
    const rootQueryId = ref.rootQueryId()
    // Read before subscribing: the root's cached rows are what the rebuilt chain can't
    // trust, even while a cold relation still keeps the page's own snapshot loading.
    const baselineRevision = ref.rootFetchedRevision()
    const reset = this.#chainReset
    const retiredInFlight = rootQueryId !== undefined && this.#retiredInFlight.delete(rootQueryId)
    const cachedBeforeReset =
      reset !== undefined &&
      start > reset.start &&
      baselineRevision > 0 &&
      baselineRevision <= reset.revision
    // A request a retirement left in flight read the old chain; wait for it to settle,
    // ignore it, then refetch. Other in-flight requests are trusted, such as one this
    // window started after the reset for a page it has since evicted.
    const inFlightBeforeAttach = retiredInFlight && ref.rootHasRequestInFlight()
    const mustRevalidate =
      !inFlightBeforeAttach && (retiredInFlight || cachedBeforeReset) && baselineRevision > 0
    const slot = new PageChainSlot({
      inFlightBeforeAttach,
      mustRevalidate,
      baselineRevision,
    })
    const page: WindowPage<T, S, TParams, TMeta, TQuery> = {
      start,
      ref,
      unsubscribe: () => {},
      staleTime,
      lastUsed: ++this.#clock,
      failure: undefined,
      slot,
    }
    this.#pages.set(start, page)
    page.unsubscribe = ref.subscribe(() => this.#pageChanged(start, page), {
      staleTime,
      holdsRetry: () => this.#lifetime.inUse,
    })
    if (mustRevalidate && !ref.rootHasRequestInFlight()) {
      // ref.subscribe() already starts an SWR fetch when staleTime expired; only call
      // ref.refetch() when the cached page was still within staleTime.
      ref.refetch()
    }
    this.#pageChanged(start, page)
    if (this.#pagerEpoch !== epochBefore) return true
    const current = this.#pages.get(start)
    return (
      current === page &&
      !page.slot.isPending &&
      page.failure === undefined &&
      page.ref.getSnapshot().status === 'success'
    )
  }

  #pageChanged(start: number, expectedPage?: WindowPage<T, S, TParams, TMeta, TQuery>): void {
    const page = this.#pages.get(start)
    if (!page || (expectedPage && page !== expectedPage)) return
    const state = page.ref.getSnapshot()
    // Freshness is the root fetch's alone: a relation failing or loading says nothing
    // about whether the page's rows belong to this chain.
    const action = page.slot.observe(page.ref.rootState() ?? state, {
      currentRevision: page.ref.rootFetchedRevision(),
    })
    if (action.kind === 'refetch') {
      page.ref.refetch()
      return
    }
    if (action.kind === 'revalidation-failed') {
      // Both chain-rebuild revalidations and protocol-error retries cannot trust
      // stale cached rows when the refetch fails; surface the failure directly, even
      // while a relation is still loading, since the slot is no longer pending.
      page.failure = action.error
    } else if (action.kind === 'ready' && state.status === 'success') {
      const metadata = page.ref.rootMetadata()
      page.failure = undefined
      const effect = this.#pager.pageSucceeded(
        {
          start,
          rowCount: state.data.length,
          ids: state.data.map(item => this.#host.adapter.getId(item)),
          continuation: metadata.continuation,
          total: metadata.total,
          revision: page.ref.rootFetchedRevision(),
        },
        this.#pagerView,
      )
      const nextGeneration = this.#pager.chainGeneration ?? 0
      if (nextGeneration !== this.#lastChainGeneration) {
        this.#lastChainGeneration = nextGeneration
        // An earlier reset further up still applies, so keep the lower start; the newer
        // revision covers every page fetched before either reset.
        this.#chainReset = {
          start: Math.min(this.#chainReset?.start ?? start, start),
          revision: this.#host.queryStore.fetchRevision,
        }
      }
      this.#applyPageSuccessEffect(start, effect)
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
    const page = this.#pages.get(start)
    const state = page?.ref.getSnapshot()
    if (page && !page.failure && !page.slot.isPending && state?.status === 'success') {
      state.data.forEach((item, index) => retired.set(start + index, item))
    }
    const inFlightQueryId = page?.ref.rootHasRequestInFlight() ? page.ref.rootQueryId() : undefined
    if (inFlightQueryId !== undefined) this.#retiredInFlight.add(inFlightQueryId)
    this.#dropPage(start)
  }

  #rebuildData(): void {
    const data = new Map<number, T>()
    for (const [index, item] of this.#retired ?? []) {
      if (index < (this.#total ?? Infinity)) data.set(index, item)
    }
    const pages = Array.from(this.#pages.values()).sort((a, b) => a.start - b.start)
    for (const page of pages) {
      if (page.failure || page.slot.isPending) continue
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
        this.#lifetime.markUnthrownFailure(key)
      }
      settled = true
    }
    if (settled) {
      if (!this.#lifetime.owned) {
        this.#lifetime.settledRenderRead(this.#hasOnlyFailedColdReads())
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
    if (!this.#lifetime.owned && !this.#lifetime.hasPendingReads) return
    const staleTime = this.#effectiveStaleTime()
    let clearedFailure = false
    let refetchedError = false
    for (const page of this.#pages.values()) {
      if (!force && page.staleTime === staleTime) continue
      const pageState = page.ref.getSnapshot()
      if (force && (page.failure || pageState.status === 'error')) {
        if (page.failure) {
          page.failure = undefined
          page.slot.markRevalidating(page.ref.rootFetchedRevision())
          clearedFailure = true
        }
        page.ref.refetch()
        refetchedError = true
      }
      const unsubscribe = page.ref.subscribe(() => this.#pageChanged(page.start, page), {
        staleTime,
        ...(fetchedAfter === undefined ? {} : { fetchedAfter }),
        holdsRetry: () => this.#lifetime.inUse,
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
      status: page.slot.isPending ? 'loading' : page.failure ? 'error' : state.status,
      rowCount:
        state.status === 'success' && !page.slot.isPending && !page.failure ? state.data.length : 0,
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
      if (page.slot.isPending || page.ref.getSnapshot().isFetching) return true
    }
    return false
  }

  #hasOnlyFailedColdReads(): boolean {
    if (this.#lifetime.reads.size === 0 || this.#lifetime.hasPendingReads) return false
    for (const read of this.#lifetime.reads.values()) {
      if (this.getSnapshot(read.value.range).status !== 'error') return false
    }
    return true
  }

  #pruneRecoveredFailedReadRetries(): void {
    this.#lifetime.pruneRecoveredFailedReadRetries(
      (_key, value) => this.getSnapshot(value.range).status === 'error',
    )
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
        if (this.#lifetime.hasPendingReads) {
          this.#hasUnclaimedColdRead = true
          this.#lifetime.handoffToAwaitingRender(() =>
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
    this.#chainReset = undefined
    this.#lastChainGeneration = this.#pager.chainGeneration ?? 0
    this.#retiredInFlight.clear()
    this.#data = EMPTY_DATA
    this.#total = undefined
    this.#snapshotCache.clear()
    this.#hasUnclaimedColdRead = false
    this.#cleanupFromOwnerUnmount = false
    this.#lifetime.reset()
    this.#onEvict?.()
  }
}
