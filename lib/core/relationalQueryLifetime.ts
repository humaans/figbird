import type { BoundaryFailures } from './renderReadLease.js'
import type { Clock, ClockTimer } from './clock.js'
import { QueryLifetime } from './queryLifetime.js'
import { isWithinStaleTime, validateStaleTime } from './staleTime.js'

interface QueryLease {
  source: 'subscriber' | 'prepare' | 'prefetch'
  staleTime: number
  holdsRetry?: () => boolean
}

interface PrefetchLease {
  at: number
  release: () => void
  timer: ClockTimer
}

/** Shared identity for a `useQueries()` parallel suspension so failures release together. */
export interface ColdReadGroup {
  observed: boolean
}

/**
 * Single-root specialization of `QueryLifetime` adding `prefetch()` and
 * `useQueries()` parallel cold-read grouping.
 */
export class RelationalQueryLifetime<TListener> extends QueryLifetime<TListener, QueryLease, null> {
  readonly #clock: Clock
  readonly #defaultStaleTime: number
  #prefetch: PrefetchLease | null = null
  #coldReadGroup: ColdReadGroup = { observed: false }

  constructor(
    clock: Clock,
    defaultStaleTime: number,
    boundaryFailures: BoundaryFailures,
    onLeaseExpired: () => void,
  ) {
    super(clock, boundaryFailures, onLeaseExpired)
    this.#clock = clock
    this.#defaultStaleTime = defaultStaleTime
  }

  retain(
    listener: TListener,
    options?: {
      source?: QueryLease['source']
      staleTime?: number | undefined
      holdsRetry?: (() => boolean) | undefined
    },
  ): QueryLease {
    const lease: QueryLease = {
      source: options?.source ?? 'subscriber',
      staleTime:
        options?.staleTime === undefined
          ? this.#defaultStaleTime
          : validateStaleTime(options.staleTime, 'query(): staleTime'),
      ...(options?.holdsRetry ? { holdsRetry: options.holdsRetry } : {}),
    }
    this.acquire(listener, lease)
    return lease
  }

  prefetch(staleTime: number, retain: () => () => void): void {
    const now = this.#clock.now()
    if (this.#prefetch && isWithinStaleTime(this.#prefetch.at, staleTime, now)) return
    this.#releasePrefetch()
    const release = retain()
    const timer = this.#clock.setTimeout(() => this.#releasePrefetch(), staleTime)
    timer.unref()
    this.#prefetch = { at: now, release, timer }
  }

  /** A render is suspended on the root read's promise. */
  get awaited(): boolean {
    return this.hasPendingReads
  }

  get coldReadGroup(): ColdReadGroup {
    return this.#coldReadGroup
  }

  setColdReadGroup(group: ColdReadGroup): void {
    this.#coldReadGroup = group
  }

  /**
   * Release a failed cold read: only a reader that threw the failure to its boundary
   * may arm a retry. If no reader in a parallel group has rendered the failure yet,
   * leave an unowned error in place so a slow render still throws it.
   */
  observeColdFailure(observed: boolean, stillFailed: () => boolean, abandon: () => void): void {
    if (observed) {
      this.#coldReadGroup.observed = true
      this.observeFailure('root', null, { stillFailed, onUnowned: abandon })
    } else if (this.#coldReadGroup.observed) {
      this.observeFailure('root', null, {
        stillFailed,
        onUnowned: abandon,
        countBoundaryThrow: false,
      })
    }
  }

  suspensePromise(start: () => void): Promise<void> {
    if (this.reads.get('root')?.status === 'settled') return Promise.resolve()
    return this.read('root', null, start)
  }

  settleSuspense(error: Error | null): void {
    const wasPending = this.reads.get('root')?.status === 'pending'
    this.settle('root', null, error)
    if (error) this.markUnthrownFailure('root')
    else this.clearUnthrownFailure('root')
    if (wasPending) this.holdForRender()
  }

  override dispose(): void {
    this.#releasePrefetch()
    super.dispose()
  }

  #releasePrefetch(): void {
    const lease = this.#prefetch
    this.#prefetch = null
    if (!lease) return
    lease.timer.cancel()
    lease.release()
  }
}
