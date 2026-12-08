import type { PageCursor } from '../adapters/adapter.js'
import type { PageContinuation } from '../adapters/queryPage.js'
import type { QueryDescriptor } from './queryTypes.js'
import { sameValue } from './valueEquality.js'

const EMPTY_CURSOR_PAGE_ERROR = 'Native window page reported hasMore without returning rows'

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
 * Epoch-stamped freshness guard for a page attached to a cursor or offset chain.
 *
 * Shared by `PagedQueryRoot` (`.paginate()`) and `WindowQueryRef` (`useWindowQuery()`)
 * so both handle stale cache hits and stale in-flight responses from prior chain epochs
 * through one finite state machine:
 * - `awaiting-stale-flight`: an in-flight request predating this chain epoch must settle
 *   first; ignore its response, then trigger `refetch()` and enter `revalidating`.
 * - `revalidating`: hide stale cached rows until this epoch's refetch settles; if that
 *   refetch fails, enter `failed` and surface `revalidation-failed` instead of trusting
 *   stale cached rows.
 * - `failed`: revalidation failed; keep ignoring stale cached rows until a newer fetch
 *   starts or commits.
 * - `fresh`: responses belong to this chain epoch.
 */
export class PageChainSlot {
  readonly epoch: number
  #phase: PageSlotPhase
  #sawFetch = false
  #baselineRevision: number | undefined

  constructor({
    epoch = 0,
    inFlightBeforeAttach = false,
    mustRevalidate = false,
    baselineRevision,
  }: {
    epoch?: number
    inFlightBeforeAttach?: boolean
    mustRevalidate?: boolean
    baselineRevision?: number
  } = {}) {
    this.epoch = epoch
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

  /** True while cached rows or an in-flight request predate this chain epoch. */
  get isPending(): boolean {
    return this.#phase === 'awaiting-stale-flight' || this.#phase === 'revalidating'
  }

  /** Transition a slot to revalidating (e.g. when refetching stale cached rows or protocol errors). */
  markRevalidating(baselineRevision?: number): void {
    this.#phase = 'revalidating'
    this.#sawFetch = false
    this.#baselineRevision = baselineRevision
  }

  /** Observe the backing query's latest state against the chain's active epoch and fetch revision. */
  observe(
    state: PageSlotSnapshot,
    options?: { currentEpoch?: number; currentRevision?: number },
  ): PageSlotAction {
    if (options?.currentEpoch !== undefined && this.epoch !== options.currentEpoch) {
      return { kind: 'ignore' }
    }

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

export interface CursorPageSuccess {
  start: number
  rowCount: number
  ids: ReadonlyArray<string | number | undefined>
  continuation: PageContinuation
  total: number | undefined
}

export interface CursorChainEffect {
  readonly updateTotal?: boolean
  readonly total?: number | undefined
  readonly retire?: readonly number[]
  readonly fail?: Error
}

interface RootChainSignature {
  rowCount: number
  continuation: PageContinuation
  total: number | undefined
  ids?: ReadonlyArray<string | number | undefined>
}

/**
 * Pure cursor-checkpoint topology tracker.
 *
 * Tracks absolute-index cursor checkpoints, root-chain stability (ordering-stable vs
 * opaque cursors), terminal/server totals, empty-page protocol violations, and descendant
 * retirements when checkpoints shift.
 */
export class CursorChain {
  readonly #cursorStability: 'ordering' | undefined
  #generation = 0
  #cursorAt = new Map<number, PageCursor | undefined>([[0, undefined]])
  #terminalIndex: number | undefined
  #serverTotal: number | undefined
  #rootChain: RootChainSignature | undefined

  constructor(cursorStability: 'ordering' | undefined) {
    this.#cursorStability = cursorStability
  }

  /** Monotonic counter incremented whenever checkpoints after a page are invalidated. */
  get generation(): number {
    return this.#generation
  }

  get terminalIndex(): number | undefined {
    return this.#terminalIndex
  }

  cursorAt(start: number): PageCursor | undefined {
    return this.#cursorAt.get(start)
  }

  hasCheckpoint(start: number): boolean {
    return this.#cursorAt.has(start)
  }

  nearestCheckpoint(index: number): number {
    let nearest = 0
    for (const checkpoint of this.#cursorAt.keys()) {
      if (checkpoint <= index && checkpoint > nearest) nearest = checkpoint
    }
    return nearest
  }

  recordPage(page: CursorPageSuccess, existingStarts: Iterable<number>): CursorChainEffect {
    let updateTotal = false
    let total: number | undefined
    const retire: number[] = []
    const setTotal = (next: number | undefined) => {
      updateTotal = true
      total = next
    }
    const resetAfter = (start: number) => {
      let invalidated = start === 0
      for (const existingStart of existingStarts) {
        if (existingStart > start) {
          retire.push(existingStart)
          invalidated = true
        }
      }
      for (const checkpoint of Array.from(this.#cursorAt.keys())) {
        if (checkpoint > start) {
          this.#cursorAt.delete(checkpoint)
          invalidated = true
        }
      }
      if (start === 0) {
        this.#serverTotal = undefined
        this.#terminalIndex = undefined
        setTotal(undefined)
      } else if (this.#terminalIndex !== undefined && this.#terminalIndex > start) {
        this.#terminalIndex = this.#serverTotal
        if (this.#serverTotal === undefined) setTotal(undefined)
      }
      if (invalidated) this.#generation += 1
    }

    if (page.start === 0) {
      // Later pages hang off page zero's end cursor, and their absolute starts off
      // its row count and the total; a value-only change to its rows keeps them.
      // Only an `ordering` cursor promises to stay valid while those hold. Any other
      // cursor is opaque — a position-encoded one repeats when a row moves out of
      // page zero — so its row ids must match too.
      const chain: RootChainSignature = {
        rowCount: page.rowCount,
        continuation: page.continuation,
        total: page.total,
        ...(this.#cursorStability === 'ordering' ? {} : { ids: page.ids }),
      }
      if (this.#rootChain !== undefined && !sameValue(this.#rootChain, chain)) {
        resetAfter(0)
      }
      this.#rootChain = chain
    }
    if (page.total !== undefined) {
      this.#serverTotal = page.total
      setTotal(page.total)
      this.#terminalIndex = page.total
    }
    if (page.continuation.kind === 'done') {
      if (page.start > 0) resetAfter(page.start)
      this.#terminalIndex = page.start + page.rowCount
      if (this.#serverTotal === undefined) {
        setTotal(this.#terminalIndex)
      }
      return {
        ...(updateTotal ? { updateTotal: true, total } : {}),
        ...(retire.length > 0 ? { retire } : {}),
      }
    }
    if (page.rowCount === 0) {
      return {
        ...(updateTotal ? { updateTotal: true, total } : {}),
        ...(retire.length > 0 ? { retire } : {}),
        fail: new Error(EMPTY_CURSOR_PAGE_ERROR),
      }
    }
    if (page.continuation.kind === 'cursor') {
      const nextStart = page.start + page.rowCount
      // If this page previously terminated the list (no server total), growing into a
      // cursor lifts the stale terminal cap so paging can continue past it.
      if (
        this.#terminalIndex !== undefined &&
        this.#serverTotal === undefined &&
        nextStart >= this.#terminalIndex
      ) {
        this.#terminalIndex = undefined
        setTotal(undefined)
      }
      if (page.start > 0) {
        let nextCheckpoint: number | undefined
        for (const checkpoint of this.#cursorAt.keys()) {
          if (
            checkpoint > page.start &&
            (nextCheckpoint === undefined || checkpoint < nextCheckpoint)
          ) {
            nextCheckpoint = checkpoint
          }
        }
        if (
          nextCheckpoint !== undefined &&
          (nextCheckpoint !== nextStart ||
            !sameValue(this.#cursorAt.get(nextCheckpoint), page.continuation.cursor))
        ) {
          resetAfter(page.start)
        }
      }
      this.#cursorAt.set(nextStart, page.continuation.cursor)
    }
    return {
      ...(updateTotal ? { updateTotal: true, total } : {}),
      ...(retire.length > 0 ? { retire } : {}),
    }
  }

  reset(): void {
    this.#generation += 1
    this.#cursorAt = new Map([[0, undefined]])
    this.#terminalIndex = undefined
    this.#serverTotal = undefined
    this.#rootChain = undefined
  }
}
