import type { BoundaryFailures } from './renderReadLease.js'
import type { Clock, ClockTimer } from './clock.js'
import { QueryLifetime } from './queryLifetime.js'
import { isWithinStaleTime, validateStaleTime } from './staleTime.js'

type QueryLease =
  | { source: 'subscriber'; staleTime: number; holdsRetry?: () => boolean }
  | { source: 'prefetch'; staleTime: number; adoptableUntil: number | null }
  | { source: 'prepare'; staleTime: number; preparationGeneration: number }

type PreparedAdoption =
  | { kind: 'idle'; adoptedThrough: number }
  | { kind: 'wave'; generation: number }

type FreshnessDecision =
  | { kind: 'adopt' }
  | { kind: 'check'; staleTime: number; fetchedAfter?: number | undefined }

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
 * Single-root specialization of `QueryLifetime` adding `prepare()` / `prefetch()`
 * adoption waves and `useQueries()` parallel cold-read grouping.
 */
export class RelationalQueryLifetime<TListener> extends QueryLifetime<TListener, QueryLease, null> {
  readonly #clock: Clock
  readonly #defaultStaleTime: number
  #nextPreparationGeneration = 0
  #preparedAdoption: PreparedAdoption = { kind: 'idle', adoptedThrough: 0 }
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
  ): FreshnessDecision {
    const source = options?.source ?? 'subscriber'
    const staleTime =
      options?.staleTime === undefined
        ? this.#defaultStaleTime
        : validateStaleTime(options.staleTime, 'query(): staleTime')
    const lease: QueryLease =
      source === 'prepare'
        ? { source, staleTime, preparationGeneration: ++this.#nextPreparationGeneration }
        : source === 'prefetch'
          ? { source, staleTime, adoptableUntil: this.#clock.now() + staleTime }
          : {
              source,
              staleTime,
              ...(options?.holdsRetry ? { holdsRetry: options.holdsRetry } : {}),
            }
    const adoptsPreparation = source === 'subscriber' && this.#claimPreparedAdoption()
    const adoptsPrefetch = source === 'prepare' && this.#claimPrefetch()
    this.acquire(listener, lease)
    const claim = this.claimRenderRead(staleTime)
    if (claim) return claim
    return adoptsPreparation
      ? { kind: 'adopt' }
      : {
          kind: 'check',
          staleTime: adoptsPrefetch && options?.staleTime === undefined ? Infinity : staleTime,
        }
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

  /** `staleTime` is the tolerance the graph accepts cached results with. */
  graphStarted(staleTime = 0, fetchedAfter?: number): void {
    this.startRenderRead(!this.owned, staleTime, fetchedAfter)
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
    if (wasPending && !this.owned) this.settledRenderRead(error !== null)
  }

  override reset(): void {
    if (this.#preparedAdoption.kind === 'wave') {
      this.#preparedAdoption = { kind: 'idle', adoptedThrough: this.#preparedAdoption.generation }
    }
    super.reset()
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

  #claimPreparedAdoption(): boolean {
    const adoption = this.#preparedAdoption
    const adoptedThrough = adoption.kind === 'wave' ? adoption.generation : adoption.adoptedThrough
    let newestActive = adoptedThrough
    for (const lease of this.owners.values()) {
      if (lease.source === 'prepare') {
        newestActive = Math.max(newestActive, lease.preparationGeneration)
      }
    }
    if (newestActive > adoptedThrough) {
      this.#preparedAdoption = { kind: 'wave', generation: newestActive }
      queueMicrotask(() => {
        const current = this.#preparedAdoption
        if (current.kind === 'wave' && current.generation === newestActive) {
          this.#preparedAdoption = { kind: 'idle', adoptedThrough: newestActive }
        }
      })
    }
    return this.#preparedAdoption.kind === 'wave'
  }

  #claimPrefetch(): boolean {
    const now = this.#clock.now()
    let claimed = false
    for (const lease of this.owners.values()) {
      if (lease.source === 'prefetch' && lease.adoptableUntil !== null) {
        claimed ||= now < lease.adoptableUntil
        lease.adoptableUntil = null
      }
    }
    return claimed
  }
}
