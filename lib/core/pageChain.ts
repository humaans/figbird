import type { PageCursor } from '../adapters/adapter.js'
import type { QueryDescriptor } from './queryTypes.js'

/** Build a canonical offset-paginated query descriptor shared by `.paginate()` and `useWindowQuery()`. */
export function buildOffsetPageDescriptor(
  serviceName: string,
  query: Record<string, unknown>,
  limit: number,
  skip: number,
): QueryDescriptor {
  return {
    serviceName,
    method: 'find',
    params: {
      query: {
        ...query,
        $limit: limit,
        $skip: skip,
      },
    },
  }
}

/** Build a canonical cursor-paginated query descriptor shared by `.paginate()` and `useWindowQuery()`. */
export function buildCursorPageDescriptor(
  serviceName: string,
  query: Record<string, unknown>,
  limit: number,
  after: PageCursor | undefined,
  includeTotal: boolean,
): QueryDescriptor {
  return {
    serviceName,
    method: 'find',
    params: { query },
    page: {
      limit,
      ...(after !== undefined ? { after } : {}),
      includeTotal,
    },
  }
}

export type PageSlotPhase = 'awaiting-stale-flight' | 'revalidating' | 'failed' | 'fresh'

export type PageSlotAction =
  | { kind: 'ignore' }
  | { kind: 'refetch' }
  | { kind: 'revalidation-failed'; error: Error }
  | { kind: 'ready' }

export interface PageSlotSnapshot {
  isFetching: boolean
  error: Error | null
}

/**
 * Freshness guard for a page attached to a cursor or offset chain.
 *
 * Shared by `PagedQueryRoot` (`.paginate()`) and `WindowQueryRef` (`useWindowQuery()`)
 * so both handle stale cache hits and stale in-flight responses from before a chain
 * reset through one finite state machine. A reset replaces or drops a page's slot, so a
 * slot only ever observes its own chain:
 * - `awaiting-stale-flight`: an in-flight request predating this chain must settle
 *   first; ignore its response, then trigger `refetch()` and enter `revalidating`.
 * - `revalidating`: hide stale cached rows until this chain's refetch settles; if that
 *   refetch fails, enter `failed` and surface `revalidation-failed` instead of trusting
 *   stale cached rows.
 * - `failed`: revalidation failed; keep ignoring stale cached rows until a newer fetch
 *   starts or commits. The slot is no longer `isPending` here, so on
 *   `revalidation-failed` the caller must drop the page or mark it failed itself.
 * - `fresh`: responses belong to this chain.
 */
export class PageChainSlot {
  #phase: PageSlotPhase
  #sawFetch = false
  #baselineRevision: number | undefined

  constructor({
    inFlightBeforeAttach = false,
    mustRevalidate = false,
    baselineRevision,
  }: {
    inFlightBeforeAttach?: boolean
    mustRevalidate?: boolean
    baselineRevision?: number
  } = {}) {
    if (inFlightBeforeAttach) {
      this.#phase = 'awaiting-stale-flight'
    } else if (mustRevalidate) {
      this.#phase = 'revalidating'
      this.#baselineRevision = baselineRevision
    } else {
      this.#phase = 'fresh'
    }
  }

  get phase(): PageSlotPhase {
    return this.#phase
  }

  /** True while cached rows or an in-flight request predate this chain. */
  get isPending(): boolean {
    return this.#phase === 'awaiting-stale-flight' || this.#phase === 'revalidating'
  }

  /** Transition a slot to revalidating (e.g. when refetching stale cached rows or protocol errors). */
  markRevalidating(baselineRevision?: number): void {
    this.#phase = 'revalidating'
    this.#sawFetch = false
    this.#baselineRevision = baselineRevision
  }

  /** Observe the backing query's latest state against its current fetch revision. */
  observe(state: PageSlotSnapshot, options?: { currentRevision?: number }): PageSlotAction {
    if (this.#phase === 'awaiting-stale-flight') {
      if (state.isFetching) return { kind: 'ignore' }
      this.#phase = 'revalidating'
      this.#sawFetch = false
      this.#baselineRevision = options?.currentRevision
      return { kind: 'refetch' }
    }

    if (this.#phase === 'failed') {
      if (state.isFetching) {
        this.#phase = 'revalidating'
        this.#sawFetch = true
        return { kind: 'ignore' }
      }
      if (
        !state.error &&
        this.#baselineRevision !== undefined &&
        options?.currentRevision !== undefined &&
        options.currentRevision > this.#baselineRevision
      ) {
        this.#phase = 'fresh'
        return { kind: 'ready' }
      }
      return { kind: 'ignore' }
    }

    if (this.#phase === 'revalidating') {
      if (state.isFetching) {
        this.#sawFetch = true
        return { kind: 'ignore' }
      }
      if (!this.#sawFetch) return { kind: 'ignore' }
      if (state.error) {
        this.#phase = 'failed'
        return { kind: 'revalidation-failed', error: state.error }
      }
      if (
        this.#baselineRevision !== undefined &&
        options?.currentRevision !== undefined &&
        options.currentRevision <= this.#baselineRevision
      ) {
        return { kind: 'ignore' }
      }
      this.#phase = 'fresh'
      return { kind: 'ready' }
    }

    return { kind: 'ready' }
  }
}
