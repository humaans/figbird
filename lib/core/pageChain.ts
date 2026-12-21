import type { RemovedSlots, QueryPage } from '../adapters/queryPage.js'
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

/** A page has already deducted its own gaps. Restore the original
 * count before combining deletions across the whole result. */
export function reportedPageTotal({
  total,
  removedSlots,
}: Pick<QueryPage, 'total' | 'removedSlots'>): number | undefined {
  return total === undefined ? undefined : total + (removedSlots?.size ?? 0)
}

/** Deduct a confirmed deletion once across the result. An overlapping
 * request may already include that deletion in its count. Keep the corrected
 * count until a request sent after the deletion can replace it. */
export class PageTotal {
  #reported: number | undefined
  #sentAt = 0
  #removed = new Set<string>()
  #removedAt = 0

  get value(): number | undefined {
    return this.#reported === undefined
      ? undefined
      : Math.max(0, this.#reported - this.#removed.size)
  }

  report(total: number | undefined, sentAt = 0): void {
    if (sentAt < this.#sentAt || (this.#reported !== undefined && sentAt < this.#removedAt)) return
    this.#reported = total
    this.#sentAt = sentAt
    if (sentAt >= this.#removedAt) this.#removed.clear()
  }

  remove(id: string, at: number): void {
    if (at <= this.#sentAt) return
    this.#removed.add(id)
    this.#removedAt = Math.max(this.#removedAt, at)
  }

  replay(slots: RemovedSlots | undefined): void {
    if (slots) for (const { id, at } of slots.values()) this.remove(id, at)
  }
}

export type PageSlotPhase = 'revalidating' | 'failed' | 'fresh'

export type PageSlotAction =
  | { kind: 'ignore' }
  | { kind: 'revalidation-failed'; error: Error }
  | { kind: 'ready' }

export interface PageSlotSnapshot {
  isFetching: boolean
  error: Error | null
}

/**
 * Guard for a window page that is refetched after it failed. The page's query may
 * still hold the rows the failure rejected, so they stay hidden until a newer
 * response settles:
 * - `revalidating`: the refetch is out; if it fails, enter `failed` and report
 *   `revalidation-failed` instead of falling back to the rejected rows.
 * - `failed`: the refetch failed; keep the rows hidden until a newer fetch starts or
 *   commits. The slot is no longer `isPending` here, so the caller marks the page
 *   failed itself.
 * - `fresh`: the page's rows are its query's.
 */
export class PageChainSlot {
  #phase: PageSlotPhase = 'fresh'
  #sawFetch = false
  #baselineRevision: number | undefined

  get phase(): PageSlotPhase {
    return this.#phase
  }

  /** True while the page's rows wait on its refetch. */
  get isPending(): boolean {
    return this.#phase === 'revalidating'
  }

  /** Hide the page's rows until a fetch newer than `baselineRevision` settles. */
  markRevalidating(baselineRevision?: number): void {
    this.#phase = 'revalidating'
    this.#sawFetch = false
    this.#baselineRevision = baselineRevision
  }

  /** Observe the backing query's latest state against its current fetch revision. */
  observe(state: PageSlotSnapshot, options?: { currentRevision?: number }): PageSlotAction {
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
