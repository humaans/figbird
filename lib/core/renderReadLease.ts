import type { Clock, ClockTimer } from './clock.js'

/** Suspense retries have no committed subscription yet. Keep their results through a render window. */
export const RENDER_READ_LEASE_MS = 5 * 60_000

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

/**
 * Holds a query a render used until the component commits and subscribes. React doesn't
 * say when it throws a render away, so the hold ends on its own.
 */
export class RenderReadLease {
  readonly #clock: Clock
  readonly #onExpire: () => void
  #timer: ClockTimer | null = null

  constructor(clock: Clock, onExpire: () => void) {
    this.#clock = clock
    this.#onExpire = onExpire
  }

  /** A render may still commit and expects this result. */
  get active(): boolean {
    return this.#timer !== null
  }

  /** A render used the query, or the read it is suspended on settled. */
  renew(): void {
    this.#timer?.cancel()
    this.#timer = this.#clock.setTimeout(() => {
      this.#timer = null
      this.#onExpire()
    }, RENDER_READ_LEASE_MS)
    this.#timer.unref()
  }

  /** A reader subscribed, or the query was torn down. */
  end(): void {
    this.#timer?.cancel()
    this.#timer = null
  }
}
