import { sameValue } from './valueEquality.js'
import type { BoundaryFailures } from './renderReadLease.js'
import type { Clock, ClockTimer } from './clock.js'
import { normalizeError } from './errors.js'
import type { FetchReason } from './events.js'
import type { InspectedQuery } from './figbird.js'
import { computeRetryDelay } from './retryDelay.js'
import {
  appendQueryFetchStat,
  normalizeRetry,
  type QueryFetchStats,
  type RetryDelay,
} from './queryFetchRunner.js'
import { RelationalQueryLifetime, type ColdReadGroup } from './relationalQueryLifetime.js'
import type { RelationalQueryState } from './relationalQuery.js'
import { isWithinStaleTime } from './staleTime.js'

interface CustomQueryHost<T> {
  clock: Clock
  boundaryFailures: BoundaryFailures
  assertActive(): void
  fetch(): Promise<T>
  isRetryable(error: Error): boolean
  retry: number | false
  retryDelay: RetryDelay | undefined
  onChange(): void
  onActive(): void
  onIdle(): void
  onSettled(): void
  onLeaseExpired(): void
  onAbandoned(): void
}

type Listener<T> = (state: RelationalQueryState<T>) => void

/** Opaque query results share read leases and retry/stats helpers with entity queries, never entity maintenance. */
export class CustomQueryRef<T> {
  readonly #host: CustomQueryHost<T>
  readonly #key: string
  readonly #serviceName: string
  readonly #method: string
  readonly #args: readonly unknown[]
  readonly #retry: number | false
  readonly #lifetime: RelationalQueryLifetime<Listener<T>>
  #state: RelationalQueryState<T> = { status: 'idle', data: null, error: null, isFetching: false }
  #pending = false
  #disposed = false
  #adopted = false
  #refetchRequested = false
  #invalidated = false
  #retryTimer: ClockTimer | null = null
  #fetchedAt: number | undefined
  #stats: QueryFetchStats | undefined
  #nextFetchId = 1
  #name: string | undefined

  constructor(
    key: string,
    serviceName: string,
    method: string,
    args: readonly unknown[],
    staleTime: number,
    host: CustomQueryHost<T>,
  ) {
    this.#key = key
    this.#serviceName = serviceName
    this.#method = method
    this.#args = args
    this.#host = host
    this.#retry = normalizeRetry(host.retry)
    this.#lifetime = new RelationalQueryLifetime(host.clock, staleTime, host.boundaryFailures)
  }

  get serviceName(): string {
    return this.#serviceName
  }

  hash(): string {
    return this.#key
  }
  kind(): 'custom' {
    return 'custom'
  }
  /** @internal */
  setDisplayName(name: string | undefined): void {
    this.#name ??= name
  }
  /** @internal */
  get coldReadGroup(): ColdReadGroup {
    return this.#lifetime.coldReadGroup
  }
  /** @internal */
  setColdReadGroup(group: ColdReadGroup): void {
    this.#lifetime.setColdReadGroup(group)
  }
  getSnapshot(): RelationalQueryState<T> {
    return this.#state
  }

  subscribe(
    fn: Listener<T>,
    options?: { staleTime?: number | undefined; source?: 'subscriber' | 'prepare' | 'prefetch' },
  ): () => void {
    this.#assertActive()
    this.#host.onActive()
    this.#adopted = true
    const freshness = this.#lifetime.retain(fn, options)
    if (
      this.#state.status === 'idle' ||
      this.#invalidated ||
      (this.#state.status === 'success' && this.#state.error !== null && !this.#pending) ||
      (freshness.kind === 'check' &&
        !isWithinStaleTime(this.#fetchedAt, freshness.staleTime, this.#host.clock.now()))
    ) {
      this.#start('subscription')
    }
    this.#host.onChange()
    return () => {
      // A handle can outlive its reference, for example a failed preparation that a
      // boundary retry already replaced. Releasing it must not touch the replacement.
      if (this.#disposed) return
      this.#lifetime.release(fn)
      this.#lifetime.scheduleCleanup(
        () => {
          if (this.#pending) {
            // A render is suspended on this read; hand it over so settling keeps the lease.
            if (this.#lifetime.awaited) {
              this.#lifetime.handoffToAwaitingRender(() =>
                this.#handleLeaseExpired(() => this.#host.onLeaseExpired()),
              )
            }
            return false
          }
          return true
        },
        () => {
          // Don't idle-retain a failed read: there is no cached value to reuse, and a
          // later Suspense mount would throw the stale error without fetching.
          if (this.#state.status === 'error') this.#host.onAbandoned()
          else this.#host.onIdle()
        },
      )
      this.#host.onChange()
    }
  }

  /** @internal */
  prefetch(staleTime: number): void {
    this.#assertActive()
    this.#lifetime.prefetch(staleTime, () =>
      this.subscribe(() => {}, { source: 'prefetch', staleTime }),
    )
  }

  refetch(): void {
    this.#assertActive()
    if (this.#pending) {
      this.#refetchRequested = true
      return
    }
    this.#start('manual')
  }

  /** @internal Service-wide invalidation starts active queries and marks retained results stale. */
  invalidate(): void {
    this.#invalidated = true
    if (this.#lifetime.owned || this.#pending) this.refetch()
  }

  /** @internal */
  suspensePromise(): Promise<void> {
    this.#assertActive()
    return this.#lifetime.suspensePromise(() => {
      if (this.#state.status === 'idle') this.#start('subscription')
      this.#settle()
    })
  }

  /** @internal Restart a cold failure only when its Suspense consumer retries. */
  retryColdStart(): boolean {
    if (this.#state.status !== 'error' || !this.#lifetime.consumeFailedReadRetry('root'))
      return false
    this.refetch()
    return true
  }

  /** @internal */
  releaseColdStart(observed = true): void {
    if (this.#state.status === 'error') {
      this.#lifetime.observeColdFailure(
        observed,
        () => this.#state.status === 'error',
        () => this.#host.onAbandoned(),
      )
      return
    }
    if (!this.#adopted && this.#lifetime.canAbandon() && !this.#pending)
      this.#lifetime.scheduleCleanup(
        () => !this.#pending,
        () => this.#host.onAbandoned(),
      )
  }

  /** @internal */
  retainRenderRead(onExpire: () => void): void {
    this.#lifetime.retainRenderRead(() => this.#handleLeaseExpired(onExpire))
  }

  /** Abandon an unowned failed read when its render lease expires; otherwise defer to `fallback`. */
  #handleLeaseExpired(fallback: () => void): void {
    if (!this.#lifetime.owned && !this.#pending && this.#state.status === 'error') {
      this.#host.onAbandoned()
    } else {
      fallback()
    }
  }

  /** @internal */
  canEvictAbandonedRead(): boolean {
    return (
      this.#lifetime.canEvict() &&
      (!this.#adopted || this.#state.status === 'error') &&
      !this.#pending
    )
  }

  /** @internal A render that has not committed yet still expects this result. */
  get renderReadRetained(): boolean {
    return this.#lifetime.leased
  }

  /** @internal Idle retention may expire only results nothing holds or is fetching. */
  canExpire(): boolean {
    return !this.#lifetime.owned && !this.#pending
  }

  /** @internal */
  evictAbandonedRead(): boolean {
    if (!this.canEvictAbandonedRead()) return false
    this.#host.onAbandoned()
    return true
  }

  inspect(): InspectedQuery {
    const stats = this.#stats
    return {
      queryId: this.#key,
      generation: 1,
      serviceName: this.#serviceName,
      method: this.#method,
      custom: true,
      ...(this.#name ? { name: this.#name } : {}),
      query: { args: this.#args },
      classification: 'custom',
      classificationReasons: [{ code: 'custom-method' }],
      realtimeStrategy: 'manual',
      status: this.#state.status === 'idle' ? 'loading' : this.#state.status,
      isFetching: this.#state.isFetching,
      ...(this.#state.status === 'success' ? { data: this.#state.data } : {}),
      itemCount:
        this.#state.status === 'success'
          ? Array.isArray(this.#state.data)
            ? this.#state.data.length
            : this.#state.data == null
              ? 0
              : 1
          : 0,
      fetchedAt: this.#fetchedAt,
      prepareCount: [...this.#lifetime.owners.values()].filter(owner => owner.source === 'prepare')
        .length,
      prefetchCount: [...this.#lifetime.owners.values()].filter(
        owner => owner.source === 'prefetch',
      ).length,
      subscriberCount: [...this.#lifetime.owners.values()].filter(
        owner => owner.source === 'subscriber',
      ).length,
      fetchCount: stats?.fetchCount ?? 0,
      errorCount: stats?.errorCount ?? 0,
      ...(stats?.lastDurationMs === undefined ? {} : { lastDurationMs: stats.lastDurationMs }),
      totalDurationMs: stats?.totalDurationMs ?? 0,
      ...(stats && stats.history.length > 0 ? { fetchHistory: stats.history.slice() } : {}),
    }
  }

  /** @internal */
  dispose(): void {
    this.#disposed = true
    this.#retryTimer?.cancel()
    this.#retryTimer = null
    this.#lifetime.dispose()
    this.#state = { status: 'idle', data: null, error: null, isFetching: false }
  }

  #assertActive(): void {
    this.#host.assertActive()
    if (this.#disposed) throw new Error('figbird: custom query reference has been released')
  }

  #start(reason: Exclude<FetchReason, 'retry'>): void {
    if (this.#pending) return
    this.#host.onActive()
    this.#lifetime.clearFailedReadRetry()
    // Drop only a read the earlier failure already settled. A render may still be
    // suspended on a pending one, and the fetch started here is what settles it.
    if (this.#state.status === 'error' && this.#lifetime.reads.get('root')?.status === 'settled') {
      this.#lifetime.releaseRead('root')
    }
    this.#pending = true
    this.#invalidated = false
    this.#lifetime.graphStarted()
    this.#state =
      this.#state.status === 'success'
        ? { ...this.#state, error: null, isFetching: true }
        : { status: 'loading', data: null, error: null, isFetching: true }
    this.#notify()
    void this.#attempt(0, reason)
  }

  /**
   * Someone still waits on a retry: an owner, or a suspended render. A `retry: Infinity`
   * chain needs that render within its lease, since past it the render may be gone.
   */
  #holdsRetry(): boolean {
    if (this.#lifetime.owned) return true
    return this.#lifetime.awaited && (this.#retry !== Infinity || this.#lifetime.leased)
  }

  async #attempt(attempt: number, reason: FetchReason): Promise<void> {
    const startedAt = this.#host.clock.now()
    const fetchId = this.#nextFetchId++
    let data: T
    try {
      data = await this.#host.fetch()
    } catch (value) {
      if (this.#disposed) return
      this.#recordStat(fetchId, startedAt, false, reason)
      const error = normalizeError(value)
      if (
        this.#retry !== false &&
        attempt < this.#retry &&
        this.#host.isRetryable(error) &&
        this.#holdsRetry()
      ) {
        const next = attempt + 1
        const delay = computeRetryDelay(this.#host.retryDelay, next, error)
        this.#retryTimer = this.#host.clock.setTimeout(() => {
          this.#retryTimer = null
          if (this.#disposed) return
          if (!this.#holdsRetry()) {
            if (this.#refetchRequested) {
              this.#refetchRequested = false
              this.#invalidated = false
              void this.#attempt(0, 'follow-up')
              return
            }
            this.#finish(this.#errorState(error))
            return
          }
          void this.#attempt(next, 'retry')
        }, delay)
        this.#host.onChange()
        return
      }
      this.#finish(this.#errorState(error))
      return
    }
    if (this.#disposed) return
    this.#recordStat(fetchId, startedAt, true, reason)
    this.#fetchedAt = this.#host.clock.now()
    const stableData =
      this.#state.status === 'success' && sameValue(this.#state.data, data)
        ? this.#state.data
        : data
    this.#finish({ status: 'success', data: stableData, error: null, isFetching: false })
  }

  #errorState(error: Error): RelationalQueryState<T> {
    return this.#state.status === 'success'
      ? { ...this.#state, error, isFetching: false }
      : { status: 'error', data: null, error, isFetching: false }
  }

  #finish(nextState: RelationalQueryState<T>): void {
    this.#state = nextState
    this.#pending = false
    if (this.#refetchRequested) {
      this.#refetchRequested = false
      this.#start('follow-up')
      return
    }
    this.#settle()
    this.#notify()
    if (!this.#lifetime.owned) {
      if (this.#state.status === 'error') {
        if (this.#lifetime.leased) this.#host.onSettled()
        else this.#host.onAbandoned()
      } else if (this.#adopted) {
        // Retention postpones expiry while renderReadRetained is true, so handed-off
        // results stay alive for their lease and expire cleanly if the render abandons.
        this.#host.onIdle()
      } else {
        this.#host.onSettled()
      }
    }
  }

  #recordStat(fetchId: number, startedAt: number, ok: boolean, reason: FetchReason): void {
    this.#stats = appendQueryFetchStat(this.#stats, {
      fetchId,
      startedAt,
      durationMs: this.#host.clock.now() - startedAt,
      ok,
      reason,
    })
  }

  #settle(): void {
    if (this.#state.status === 'success' || this.#state.status === 'error') {
      this.#lifetime.settleSuspense(this.#state.status === 'error' ? this.#state.error : null)
    }
  }

  #notify(): void {
    this.#host.onChange()
    queueMicrotask(() => {
      if (this.#disposed) return
      for (const fn of this.#lifetime.owners.keys()) fn(this.#state)
    })
  }
}
