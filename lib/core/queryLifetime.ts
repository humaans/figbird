import type { Clock } from './clock.js'
import { RenderRead, type BoundaryFailures, type RenderReadClaim } from './renderReadLease.js'

interface PendingRead<T> {
  status: 'pending'
  value: T
  promise: Promise<void>
  resolve: () => void
  reject: (error: Error) => void
}

interface SettledRead<T> {
  status: 'settled'
  value: T
  promise: Promise<void>
  lastUsed: number
}

type ColdRead<T> = PendingRead<T> | SettledRead<T>

interface FailedReadRetry<T> {
  value: T
  armed: boolean
}

/**
 * Owns subscriptions, keyed Suspense cold reads, render leases, and ErrorBoundary
 * retry arming for composite queries (`RelationalQueryRef`, `CustomQueryRef`, and
 * `WindowQueryRef`). Single-read refs key on `'root'`; window refs key on range keys.
 */
export class QueryLifetime<
  TListener,
  TOwner extends { staleTime: number; holdsRetry?: (() => boolean) | undefined },
  TRead,
> {
  readonly #renderRead: RenderRead
  readonly #boundaryFailures: BoundaryFailures
  #owners = new Map<TListener, TOwner>()
  #reads = new Map<string, ColdRead<TRead>>()
  #failedReadRetries = new Map<string, FailedReadRetry<TRead>>()
  #unthrownFailures = new Map<string, number>()
  #cleanupScheduled = false
  #pendingCleanup: { canCleanup: () => boolean; cleanup: () => void } | null = null
  #generation = 0
  #clock = 0

  constructor(clock: Clock, boundaryFailures: BoundaryFailures) {
    this.#renderRead = new RenderRead(clock)
    this.#boundaryFailures = boundaryFailures
  }

  get owners(): ReadonlyMap<TListener, TOwner> {
    return this.#owners
  }

  get reads(): ReadonlyMap<string, ColdRead<TRead>> {
    return this.#reads
  }

  get owned(): boolean {
    return this.#owners.size > 0
  }

  /** At least one Suspense render is currently awaiting a pending cold read. */
  get hasPendingReads(): boolean {
    for (const read of this.#reads.values()) {
      if (read.status === 'pending') return true
    }
    return false
  }

  /** A render read the query recently and may still commit. */
  get leased(): boolean {
    return this.#renderRead.active
  }

  /**
   * An owner still in use holds the query, or a render read it within its lease and may
   * still commit. Past the lease an unowned read may belong to a render React threw away.
   * An owner that is itself a composite query (a window's page) is in use while it is.
   */
  get inUse(): boolean {
    for (const owner of this.#owners.values()) {
      if (owner.holdsRetry?.() ?? true) return true
    }
    return this.leased
  }

  /** Nothing holds the query, so cache pressure may evict it. */
  canEvict(): boolean {
    return !this.owned && !this.hasPendingReads && !this.leased
  }

  /** An explicit release may drop the query: a lease alone does not keep it. */
  canAbandon(): boolean {
    return !this.owned && !this.hasPendingReads
  }

  acquire(listener: TListener, owner: TOwner): void {
    this.#owners.set(listener, owner)
  }

  release(listener: TListener): void {
    this.#owners.delete(listener)
  }

  staleTime(): number {
    if (this.#owners.size === 0) return 0
    let staleTime = Infinity
    for (const owner of this.#owners.values()) staleTime = Math.min(staleTime, owner.staleTime)
    return staleTime
  }

  startRenderRead(unowned: boolean, staleTime: number, fetchedAfter?: number): void {
    this.#renderRead.started(unowned, staleTime, fetchedAfter)
  }

  claimRenderRead(staleTime: number): RenderReadClaim | null {
    return this.#renderRead.claim(staleTime)
  }

  /** A render used the query. Without an owner, the render's lease holds it. */
  retainRenderRead(onExpire: () => void): void {
    if (!this.owned) this.#renderRead.retain(onExpire)
  }

  /** The last owner left while a render was suspended; hand the read over to that render. */
  handoffToAwaitingRender(onExpire: () => void): void {
    if (!this.owned && this.hasPendingReads) this.#renderRead.handoffToAwaitingRender(onExpire)
  }

  settledRenderRead(failed = false): void {
    this.#renderRead.settled(failed)
  }

  read(key: string, value: TRead, start: () => void): Promise<void> {
    const existing = this.#reads.get(key)
    if (existing) {
      if (existing.status === 'settled') existing.lastUsed = ++this.#clock
      return existing.promise
    }
    let resolve = () => {}
    let reject = (_error: Error) => {}
    const promise = new Promise<void>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise
      reject = rejectPromise
    })
    this.#reads.set(key, { status: 'pending', value, promise, resolve, reject })
    start()
    return promise
  }

  settle(key: string, value: TRead, error: Error | null): void {
    const read = this.#reads.get(key)
    if (read?.status === 'settled') return
    this.#reads.set(key, {
      status: 'settled',
      value,
      promise: read?.promise ?? Promise.resolve(),
      lastUsed: ++this.#clock,
    })
    // A query may settle before anyone requests a Suspense promise.
    if (read) {
      if (error) read.reject(error)
      else read.resolve()
    }
  }

  markUnthrownFailure(key: string): void {
    this.#unthrownFailures.set(key, this.#boundaryFailures.mark())
  }

  clearUnthrownFailure(key?: string): void {
    if (key === undefined) this.#unthrownFailures.clear()
    else this.#unthrownFailures.delete(key)
  }

  /**
   * A Suspense reader threw a key's failure to its error boundary. When held by an
   * active owner, arm an in-place retry; when unowned, re-check after the commit
   * microtask so a sibling in the same commit can subscribe before abandonment.
   */
  observeFailure(
    key: string,
    value: TRead,
    options: {
      stillFailed: () => boolean
      onHeld?: () => void
      onUnowned: () => void
      countBoundaryThrow?: boolean
    },
  ): void {
    if (options.countBoundaryThrow !== false && this.#unthrownFailures.delete(key)) {
      this.#boundaryFailures.thrown()
    }
    const handleHeld = () => {
      this.armFailedReadRetry(key, value)
      options.onHeld?.()
    }
    if (this.owned) {
      handleHeld()
      return
    }
    const generation = this.#generation
    queueMicrotask(() => {
      if (generation !== this.#generation) return
      if (!options.stillFailed()) return
      if (this.owned) handleHeld()
      else options.onUnowned()
    })
  }

  /** Armed after this pass so the render that just threw does not consume its own retry. */
  armFailedReadRetry(key: string, value: TRead): void {
    const entry: FailedReadRetry<TRead> = { value, armed: false }
    this.#failedReadRetries.set(key, entry)
    queueMicrotask(() => {
      if (this.#failedReadRetries.get(key) === entry) entry.armed = true
    })
  }

  consumeFailedReadRetry(key: string): boolean {
    const mark = this.#unthrownFailures.get(key)
    const superseded = mark !== undefined && this.#boundaryFailures.caughtSince(mark)
    if (!this.#failedReadRetries.get(key)?.armed && !superseded) return false
    this.#failedReadRetries.delete(key)
    this.#unthrownFailures.delete(key)
    this.releaseRead(key)
    return true
  }

  clearFailedReadRetry(key?: string): void {
    if (key === undefined) this.#failedReadRetries.clear()
    else this.#failedReadRetries.delete(key)
  }

  pruneRecoveredFailedReadRetries(isStillFailed: (key: string, value: TRead) => boolean): void {
    if (this.#failedReadRetries.size === 0) return
    for (const [key, entry] of this.#failedReadRetries) {
      if (!isStillFailed(key, entry.value)) this.#failedReadRetries.delete(key)
    }
  }

  releaseRead(key: string): void {
    this.#reads.delete(key)
  }

  pruneSettledReads(limit: number): void {
    const reads = Array.from(this.#reads.entries())
      .filter((entry): entry is [string, SettledRead<TRead>] => entry[1].status === 'settled')
      .sort((a, b) => b[1].lastUsed - a[1].lastUsed)
    for (const [key] of reads.slice(limit)) this.#reads.delete(key)
  }

  scheduleCleanup(canCleanup: () => boolean, cleanup: () => void): void {
    this.#pendingCleanup = { canCleanup, cleanup }
    if (this.#cleanupScheduled) return
    this.#cleanupScheduled = true
    const generation = this.#generation
    queueMicrotask(() => {
      if (generation !== this.#generation) return
      const pending = this.#pendingCleanup
      this.#cleanupScheduled = false
      this.#pendingCleanup = null
      if (pending && this.#owners.size === 0 && pending.canCleanup()) pending.cleanup()
    })
  }

  reset(): void {
    this.#generation += 1
    this.#cleanupScheduled = false
    this.#pendingCleanup = null
    this.#failedReadRetries.clear()
    this.#unthrownFailures.clear()
    this.#renderRead.reset()
    this.#reads.clear()
  }

  dispose(): void {
    for (const [key, read] of this.#reads) {
      this.settle(key, read.value, new Error('figbird: instance has been disposed'))
    }
    this.#owners.clear()
    this.reset()
  }
}
