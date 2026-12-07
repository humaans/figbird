import type { Clock, ClockTimer } from './clock.js'

/** Suspense retries have no committed subscription yet. Keep their results through a render window. */
export const RENDER_READ_LEASE_MS = 5 * 60_000

/**
 * How long after a render's read settles its first subscriber takes the read as its own
 * without a freshness check. React cannot say whether a suspended render is still waiting
 * to commit or was thrown away, so this covers a boundary briefly held by slower siblings.
 * After it, the read is cached data and the subscriber's staleTime decides.
 */
export const COLD_START_ADOPTION_MS = 30_000

/**
 * Cold failures Suspense readers have thrown to error boundaries, across one instance.
 *
 * A boundary unwinds at the first failure thrown, so sibling queries that failed in the
 * same outage are never rendered and keep their error. Once a boundary has caught a
 * failure, any failure older than that catch is retried by its next render instead of
 * thrown: a boundary reset then refetches every failed sibling, not one per reset.
 */
export class BoundaryFailures {
  #thrown = 0

  /** Where a failure nobody has thrown yet stands among the thrown ones. */
  mark(): number {
    return this.#thrown
  }

  /** Counted after this render pass, so readers in the same pass still throw theirs. */
  thrown(): void {
    queueMicrotask(() => {
      this.#thrown++
    })
  }

  /** A boundary caught a failure after the marked one happened. */
  caughtSince(mark: number): boolean {
    return this.#thrown > mark
  }
}

/** What the first owner of a render's read should do about freshness. */
export type RenderReadClaim =
  | { kind: 'adopt' }
  | { kind: 'check'; staleTime: number; fetchedAfter: number | undefined }

/**
 * A read made while rendering, before the component has committed and subscribed.
 *
 * Until then nothing owns the query, so this stands in for the render: its lease keeps
 * the result from being evicted, and it remembers what the render started so the first
 * owner can take the read over as its own instead of fetching again.
 */
export class RenderRead {
  readonly #clock: Clock
  #timer: ClockTimer | null = null
  #onExpire: (() => void) | null = null
  // The read the render started: when it settled, the staleness it accepted from cache,
  // and the store's fetch revision when it began. Everything it used is that fresh or
  // was fetched after that revision.
  #awaitingOwner = false
  #claimGeneration = 0
  #settledAt = 0
  #staleTime = 0
  #fetchedAfter: number | undefined = undefined

  constructor(clock: Clock) {
    this.#clock = clock
  }

  /** The lease is running: a render may still commit and expects this result. */
  get active(): boolean {
    return this.#timer !== null
  }

  /** A render used the query. Starts or extends the lease. */
  retain(onExpire: () => void): void {
    this.#onExpire = onExpire
    this.#renew()
  }

  /** The render started the query's graph. `unowned` is false when an owner started it. */
  started(unowned: boolean, staleTime: number, fetchedAfter: number | undefined): void {
    this.#claimGeneration++
    this.#awaitingOwner = unowned
    this.#settledAt = this.#clock.now()
    this.#staleTime = staleTime
    this.#fetchedAfter = fetchedAfter
  }

  /**
   * The last owner left while a render was suspended on this read; hand the read
   * over to that render so it stays protected and adoptable when the render commits.
   */
  handoffToAwaitingRender(onExpire: () => void): void {
    this.#claimGeneration++
    this.#awaitingOwner = true
    this.#settledAt = this.#clock.now()
    this.retain(onExpire)
  }

  /** The read the render is suspended on settled; the render is about to try again. */
  settled(failed = false): void {
    this.#renew()
    this.#settledAt = this.#clock.now()
    if (failed) {
      // A Suspense render never commits an error, so a failed render read must not
      // be adopted by a later subscriber (e.g. prepare(), prefetch(), suspense: false).
      this.#claimGeneration++
      this.#awaitingOwner = false
    }
  }

  /**
   * An owner arrived, which ends the lease. Returns how that owner should treat the
   * read the render started, or null when there is none to take over.
   */
  claim(staleTime: number): RenderReadClaim | null {
    this.#endLease()
    if (!this.#awaitingOwner) return null
    const generation = this.#claimGeneration
    // Keep the read claimable through the commit's immediate StrictMode resubscription.
    queueMicrotask(() => {
      if (generation === this.#claimGeneration) this.#awaitingOwner = false
    })
    // A render that never committed leaves its read unowned. Past the adoption window
    // it is no longer this owner's read, so its freshness is checked like any other.
    if (this.#clock.now() - this.#settledAt > COLD_START_ADOPTION_MS) return null
    if (staleTime >= this.#staleTime) return { kind: 'adopt' }
    // A stricter reader than the one whose render started the read. What that render
    // fetched is fresh for everyone; what it took from cache is not.
    return { kind: 'check', staleTime, fetchedAfter: this.#fetchedAfter }
  }

  /** The query was torn down. */
  reset(): void {
    this.#endLease()
    this.#claimGeneration++
    this.#awaitingOwner = false
  }

  #renew(): void {
    if (!this.#onExpire) return
    this.#timer?.cancel()
    this.#timer = this.#clock.setTimeout(() => {
      this.#timer = null
      this.#onExpire?.()
    }, RENDER_READ_LEASE_MS)
    this.#timer.unref()
  }

  #endLease(): void {
    this.#timer?.cancel()
    this.#timer = null
    this.#onExpire = null
  }
}
