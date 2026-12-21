import { PageChainSlot } from './pageChain.js'
import { QueryLifetime } from './queryLifetime.js'
import { hashObject } from './hash.js'
import { entityKey, type EntityKey, type PageRemovalListener } from './queryTypes.js'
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
  /** A pre-deletion answer can supply rows but cannot reset the window total. */
  hasNewAnswer?: (queryId: string) => boolean
  revision?: number
  /** Hides the page's rows while it is refetched after a failure. */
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
  #removalUnsub: (() => void) | undefined
  #syncScheduled = false
  #notifyScheduled = false
  #hasUnclaimedColdRead = false
  #cleanupFromOwnerUnmount = false
  #clock = 0
  #version = 0
  #pagerEpoch = 0
  #data: ReadonlyMap<number, T> = EMPTY_DATA
  #reportedTotal: number | undefined
  // IDs already deducted from the last total while overlapping pages settle.
  #deducted: Set<EntityKey> | undefined
  // Set while a cursor chain rebuild replaces retired pages: their rows by index,
  // shown until the rebuild settles. The pages it creates are new queries of the new
  // chain generation, so nothing fetched along the old chain reaches them.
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
    // A successful sibling must not keep a failed page alive for the next
    // render. The window owns its page subscriptions as a group.
    if (!this.#lifetime.owned && !this.#lifetime.hasPendingReads) {
      for (const page of this.#pages.values()) {
        if (page.failure || page.ref.getSnapshot().status === 'error') return this.#cleanup()
      }
    }
    fallback()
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
    const slot = new PageChainSlot()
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
    if (!this.#removalUnsub && !this.#ast.snapshot) {
      const service = resolveServicePath(this.#schema, this.#ast.service)
      const root = this.#host.getState().get(service)?.queries.get(ref.rootQueryId())
      if (root?.maintenance.isProjection) {
        this.#removalUnsub = this.#host.queryStore.subscribeToPageRemovals(
          service,
          this.#removeRows,
        )
      }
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

  get #total(): number | undefined {
    return this.#reportedTotal === undefined
      ? undefined
      : Math.max(0, this.#reportedTotal - (this.#deducted?.size ?? 0))
  }

  // The page owns positions. The window owns one count across all pages,
  // including those still loading or retiring during a cursor rebuild.
  #removeRows: PageRemovalListener = (removedKey, hasNewAnswer) => {
    const removed = (this.#deducted ??= new Set())
    for (const page of this.#pages.values()) page.hasNewAnswer = hasNewAnswer
    let data: Map<number, T> | undefined
    for (const [index, item] of this.#data) {
      const key = removedKey(item)
      if (key === undefined) continue
      removed.add(key)
      data ??= new Map(this.#data)
      data.delete(index)
    }
    // A cursor rebuild may still hold the same ID at its former position.
    if (this.#retired) {
      for (const [index, item] of this.#retired) {
        if (removedKey(item) !== undefined) this.#retired.delete(index)
      }
    }
    if (!data) return
    this.#data = data
    this.#version++
    this.#scheduleNotify()
    return this.#pages.values().next().value?.ref.rootQueryId()
  }

  #pageChanged(start: number, expectedPage?: WindowPage<T, S, TParams, TMeta, TQuery>): void {
    const page = this.#pages.get(start)
    if (!page || (expectedPage && page !== expectedPage)) return
    const state = page.ref.getSnapshot()
    // A retry settles with the root fetch alone: a relation failing or loading says
    // nothing about whether the page's rows are the retried ones.
    const revision = page.ref.rootFetchedRevision()
    const action = page.slot.observe(page.ref.rootState() ?? state, {
      currentRevision: revision,
    })
    if (action.kind === 'revalidation-failed') {
      // A retry that fails cannot fall back to the rows the first failure rejected;
      // surface the failure directly, even while a relation is still loading, since
      // the slot is no longer pending.
      page.failure = action.error
    } else if (
      action.kind === 'ready' &&
      state.status === 'success' &&
      (!this.#removalUnsub || page.revision !== revision)
    ) {
      if (page.hasNewAnswer?.(page.ref.rootQueryId())) delete page.hasNewAnswer
      page.revision = revision
      const metadata = page.ref.rootMetadata()
      page.failure = undefined
      const removed = metadata.removedSlots?.size ?? 0
      const effect = this.#pager.pageSucceeded(
        {
          start,
          rowCount: state.data.length + removed,
          ids: state.data.map(item => this.#host.adapter.getId(item)),
          continuation: metadata.continuation,
          // Restore the server count. The window applies all gaps once,
          // including those discovered by another page.
          total: metadata.total === undefined ? undefined : metadata.total + removed,
          revision,
        },
        this.#pagerView,
      )
      // The first answer can establish a baseline. Only an answer
      // requested after the deletion can replace it and clear the deductions.
      if (effect.updateTotal && (!page.hasNewAnswer || this.#reportedTotal === undefined)) {
        this.#reportedTotal = effect.total
        if (!page.hasNewAnswer) this.#deducted = undefined
      }
      if (metadata.removedSlots && (this.#deducted || !page.hasNewAnswer)) {
        const ids = (this.#deducted ??= new Set())
        for (const id of metadata.removedSlots.values()) ids.add(id)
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
    if (effect.updateTotal) this.#pagerEpoch += 1
    if (effect.fail) {
      const page = this.#pages.get(start)
      if (page) page.failure = effect.fail
    }
  }

  // Keep the positions but always read the latest assembled relations.
  #copyPage(page: WindowPage<T, S, TParams, TMeta, TQuery>, target: Map<number, T>): void {
    if (page.failure || page.slot.isPending) return
    const state = page.ref.getSnapshot()
    if (state.status !== 'success') return
    const gaps = page.ref.rootMetadata().removedSlots
    let offset = 0
    for (const item of state.data) {
      while (gaps?.has(offset)) offset++
      target.set(page.start + offset++, item)
    }
  }

  #retirePage(start: number): void {
    const page = this.#pages.get(start)
    if (page) this.#copyPage(page, (this.#retired ??= new Map()))
    this.#dropPage(start)
  }

  #rebuildData(): void {
    const data = new Map<number, T>()
    const pages = Array.from(this.#pages.values()).sort((a, b) => a.start - b.start)
    let fallback: Map<number, T> | undefined
    if (this.#retired) {
      fallback = new Map()
      for (const [index, item] of this.#retired) {
        if (index < (this.#total ?? Infinity)) fallback.set(index, item)
      }
    }
    for (const page of pages) {
      if (page.hasNewAnswer) this.#copyPage(page, (fallback ??= new Map()))
      else this.#copyPage(page, data)
    }
    if (!fallback?.size) {
      this.#data = data
      return
    }

    // A refill can move a row across a page boundary while its former
    // page is still offline. The fresh position wins across the window.
    const placed = new Set<EntityKey>()
    for (const item of data.values()) {
      const id = this.#host.adapter.getId(item)
      if (id !== undefined) placed.add(entityKey(id))
    }
    for (const [index, item] of fallback) {
      if (data.has(index)) continue
      const id = this.#host.adapter.getId(item)
      if (id !== undefined) {
        if (placed.has(entityKey(id))) continue
        placed.add(entityKey(id))
      }
      data.set(index, item)
    }
    this.#data = new Map([...data].sort(([a], [b]) => a - b))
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
        state.status === 'success' && !page.slot.isPending && !page.failure
          ? state.data.length + (page.ref.rootMetadata().removedSlots?.size ?? 0)
          : 0,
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
    this.#removalUnsub?.()
    this.#removalUnsub = undefined
    for (const page of this.#pages.values()) page.unsubscribe()
    this.#pages.clear()
    this.#pager.reset()
    this.#retired = null
    this.#data = EMPTY_DATA
    this.#reportedTotal = undefined
    this.#deducted = undefined
    this.#snapshotCache.clear()
    this.#hasUnclaimedColdRead = false
    this.#cleanupFromOwnerUnmount = false
    this.#lifetime.reset()
    this.#onEvict?.()
  }
}
