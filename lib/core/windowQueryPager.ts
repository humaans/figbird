import { queryIdentityKey } from './queryIdentity.js'
import type { PageCursor } from '../adapters/adapter.js'
import type { PageContinuation } from '../adapters/queryPage.js'
import { buildCursorPageDescriptor, buildOffsetPageDescriptor } from './pageChain.js'
import type { QueryAST } from './queryBuilder.js'
import type { RelationalRootOverride } from './relationalQuery.js'
import { sameValue } from './valueEquality.js'

export interface PagerRange {
  start: number
  end: number
}

export interface PagerPage {
  start: number
  status: 'idle' | 'loading' | 'success' | 'error'
  rowCount: number
}

export interface PagerPageSuccess {
  start: number
  rowCount: number
  ids: ReadonlyArray<string | number | undefined>
  continuation: PageContinuation
  total: number | undefined
  /** Store revision of the fetch that produced this page; a new one means it was refetched. */
  revision: number
}

/** Read-only view of the pages and total owned by `WindowQueryRef`. */
export interface PagerView {
  readonly total: number | undefined
  page(start: number): PagerPage | undefined
  pages(): Iterable<PagerPage>
}

/** Unidirectional page operations planned by `WindowPager.planSync`. */
export interface PagerSyncPlan {
  readonly ensure: readonly number[]
  readonly touch: readonly number[]
}

/** Unidirectional state updates returned by `WindowPager.pageSucceeded`. */
export interface PagerSuccessEffect {
  readonly updateTotal?: boolean
  readonly total?: number | undefined
  /** Drop pages without preserving their rows (e.g. offset page-size cap). */
  readonly drop?: readonly number[]
  /**
   * Drop pages whose rows no longer sit on the cursor chain, preserving their rows
   * as retired until rebuilt pages revalidate.
   */
  readonly retire?: readonly number[]
  /** Surface a loaded page that broke the pagination protocol as that page's error. */
  readonly fail?: Error
}

export interface WindowPagerConfig {
  pageSize: number
  serviceName: string
  ast: QueryAST
}

export interface WindowPager {
  readonly chainGeneration?: number
  /**
   * The page every other page's freshness hangs off, when there is one. A cursor chain
   * learns of changes only through page zero, so its failed refetch is every range's.
   */
  readonly sentinelStart?: number
  targetStarts(range: PagerRange, preloadPages: number, total: number | undefined): number[]
  requiredStarts(range: PagerRange, view: PagerView): number[]
  fetchingStarts(range: PagerRange, preloadPages: number, view: PagerView): number[]
  rangeReady(range: PagerRange, view: PagerView): boolean
  planSync(targets: ReadonlySet<number>, view: PagerView): PagerSyncPlan
  protectedStarts(targets: ReadonlySet<number>, view: PagerView): ReadonlySet<number>
  /** The retention budget, in this pager's pages, for `maxPages` configured-size pages. */
  retainedPages(maxPages: number): number
  rootOverride(start: number): RelationalRootOverride
  pageSucceeded(page: PagerPageSuccess, view: PagerView): PagerSuccessEffect
  reset(): void
}

function targetStarts(
  range: PagerRange,
  preloadPages: number,
  pageSize: number,
  total: number | undefined,
): number[] {
  const firstVisible = Math.floor(range.start / pageSize) * pageSize
  const lastVisible = Math.floor((Math.max(range.start + 1, range.end) - 1) / pageSize) * pageSize
  const first = Math.max(0, firstVisible - preloadPages * pageSize)
  const last = lastVisible + preloadPages * pageSize
  const starts: number[] = []
  for (let start = first; start <= last; start += pageSize) {
    if (total !== undefined && start >= total) continue
    starts.push(start)
  }
  return starts
}

export class OffsetWindowPager implements WindowPager {
  #config: WindowPagerConfig
  // Pages tile the index space at the size the server actually serves, which a
  // server cap (Feathers' paginate.max) can hold below the configured pageSize.
  #pageSize: number

  constructor(config: WindowPagerConfig) {
    this.#config = config
    this.#pageSize = config.pageSize
  }

  targetStarts(range: PagerRange, preloadPages: number, total: number | undefined): number[] {
    return targetStarts(range, preloadPages * this.#pagesPerConfiguredPage(), this.#pageSize, total)
  }

  requiredStarts(range: PagerRange, view: PagerView): number[] {
    const starts = this.targetStarts(range, 0, view.total)
    return starts.length === 0 && view.total === 0 && view.page(0) ? [0] : starts
  }

  fetchingStarts(range: PagerRange, preloadPages: number, view: PagerView): number[] {
    const starts = this.targetStarts(range, preloadPages, view.total)
    return starts.length === 0 && view.total === 0 && view.page(0) ? [0] : starts
  }

  rangeReady(range: PagerRange, view: PagerView): boolean {
    return this.requiredStarts(range, view).every(start => view.page(start)?.status === 'success')
  }

  planSync(targets: ReadonlySet<number>): PagerSyncPlan {
    return { ensure: Array.from(targets), touch: [] }
  }

  protectedStarts(targets: ReadonlySet<number>, view: PagerView): ReadonlySet<number> {
    if (view.total === 0 && view.page(0)) {
      const protectedSet = new Set(targets)
      protectedSet.add(0)
      return protectedSet
    }
    return targets
  }

  retainedPages(maxPages: number): number {
    return maxPages * this.#pagesPerConfiguredPage()
  }

  rootOverride(start: number): RelationalRootOverride {
    const { ast, serviceName } = this.#config
    return {
      descriptor: buildOffsetPageDescriptor(serviceName, ast.query, this.#pageSize, start),
      config: {
        realtime: ast.snapshot ? 'disabled' : 'merge',
        fetchPolicy: 'swr',
        gcOnUnsubscribe: true,
        ...(ast.server ? { server: true } : {}),
      },
    }
  }

  pageSucceeded(page: PagerPageSuccess, view: PagerView): PagerSuccessEffect {
    let updateTotal = false
    let total: number | undefined
    if (page.total !== undefined) {
      updateTotal = true
      total = page.total
    }
    if (page.continuation.kind !== 'offset') {
      return updateTotal ? { updateTotal: true, total } : {}
    }
    const served = page.continuation.offset - page.start
    if (served <= 0 || served >= this.#pageSize) {
      return updateTotal ? { updateTotal: true, total } : {}
    }
    // A capped page leaves a gap before the next planned start. Re-plan at the
    // served size and drop pages that no longer sit on its boundaries.
    this.#pageSize = served
    const drop: number[] = []
    for (const { start } of view.pages()) {
      if (start % served !== 0) drop.push(start)
    }
    return {
      ...(updateTotal ? { updateTotal: true, total } : {}),
      ...(drop.length > 0 ? { drop } : {}),
    }
  }

  reset(): void {
    this.#pageSize = this.#config.pageSize
  }

  // `preloadPages` and `maxPages` count configured-size pages, so a server cap
  // keeps the preloaded and retained row counts rather than shrinking them.
  #pagesPerConfiguredPage(): number {
    return Math.ceil(this.#config.pageSize / this.#pageSize)
  }
}

const EMPTY_CURSOR_PAGE_ERROR = 'Native window page reported hasMore without returning rows'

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
  #rootRevision: number | undefined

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

  recordPage(page: PagerPageSuccess, existingStarts: Iterable<number>): PagerSuccessEffect {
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
      // Later pages take no realtime events of their own: page zero refetches on every
      // event, so a new fetch of it is the only sign that rows past it may have changed.
      if (
        this.#rootChain !== undefined &&
        (page.revision !== this.#rootRevision || !sameValue(this.#rootChain, chain))
      ) {
        resetAfter(0)
      }
      this.#rootChain = chain
      this.#rootRevision = page.revision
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
    this.#rootRevision = undefined
  }
}

let nextCursorPagerId = 0

export class CursorWindowPager implements WindowPager {
  #config: WindowPagerConfig
  #chain: CursorChain
  readonly #id = ++nextCursorPagerId

  constructor(config: WindowPagerConfig, cursorStability: 'ordering' | undefined) {
    this.#config = config
    this.#chain = new CursorChain(cursorStability)
  }

  get chainGeneration(): number {
    return this.#chain.generation
  }

  readonly sentinelStart = 0

  targetStarts(range: PagerRange, preloadPages: number, total: number | undefined): number[] {
    return targetStarts(range, preloadPages, this.#config.pageSize, total)
  }

  requiredStarts(range: PagerRange, view: PagerView): number[] {
    return this.#pagesForRange(range, view).map(page => page.start)
  }

  fetchingStarts(_range: PagerRange, _preloadPages: number, view: PagerView): number[] {
    return Array.from(view.pages(), page => page.start)
  }

  rangeReady(range: PagerRange, view: PagerView): boolean {
    const knownEnd = Math.min(range.end, this.#chain.terminalIndex ?? view.total ?? range.end)
    let index = range.start
    while (index < knownEnd) {
      const page = this.#pageCovering(index, view)
      if (!page || page.status !== 'success') return false
      index = page.start + page.rowCount
    }
    return true
  }

  planSync(targets: ReadonlySet<number>, view: PagerView): PagerSyncPlan {
    if (targets.size === 0) return { ensure: [], touch: [] }
    // Page zero is the cursor chain's total/reconnect sentinel. Other target blocks
    // start directly once their absolute-index checkpoint has been discovered.
    const ensure = new Set<number>([0])
    const touch = new Set<number>()
    for (const target of targets) {
      const lastIndex = Math.min(target + this.#config.pageSize - 1, (view.total ?? Infinity) - 1)
      // Walk forward across the target block so evicted interior cursor pages are
      // refetched rather than skipped when only the trailing page is still cached.
      let index = target
      while (index <= lastIndex) {
        if (this.#chain.terminalIndex !== undefined && index >= this.#chain.terminalIndex) break
        const covering = this.#pageCovering(index, view)
        if (covering) {
          touch.add(covering.start)
          index = covering.start + covering.rowCount
          continue
        }
        this.#planPath(index, view, ensure, touch)
        break
      }
    }
    return { ensure: Array.from(ensure), touch: Array.from(touch) }
  }

  protectedStarts(targets: ReadonlySet<number>, view: PagerView): ReadonlySet<number> {
    const starts = new Set<number>([0])
    // Protect every checkpoint planSync needs (including in-flight loading pages
    // refilling an evicted interior gap) so eviction never drops what sync just started.
    const { ensure, touch } = this.planSync(targets, view)
    for (const start of ensure) starts.add(start)
    for (const start of touch) starts.add(start)
    for (const target of targets) {
      const targetEnd = target + this.#config.pageSize
      for (const page of view.pages()) {
        if (
          page.status === 'success' &&
          page.start < targetEnd &&
          page.start + page.rowCount > target
        ) {
          starts.add(page.start)
        }
      }
      const lastIndex = Math.min(target + this.#config.pageSize - 1, (view.total ?? Infinity) - 1)
      const nearest = this.#chain.nearestCheckpoint(lastIndex)
      if (view.page(nearest)) starts.add(nearest)
    }
    return starts
  }

  retainedPages(maxPages: number): number {
    return maxPages
  }

  rootOverride(start: number): RelationalRootOverride {
    const { ast, pageSize, serviceName } = this.#config
    return {
      descriptor: buildCursorPageDescriptor(
        serviceName,
        ast.query,
        pageSize,
        this.#chain.cursorAt(start),
        start === 0,
      ),
      config: {
        realtime: start === 0 && !ast.snapshot ? 'refetch' : 'disabled',
        fetchPolicy: 'swr',
        gcOnUnsubscribe: true,
        server: true,
        // A follow-up page is a query of the chain generation that produced its cursor.
        ...(start === 0
          ? {}
          : { [queryIdentityKey]: `chain/${this.#id}/${this.#chain.generation}` }),
      } as NonNullable<RelationalRootOverride['config']>,
    }
  }

  pageSucceeded(page: PagerPageSuccess, view: PagerView): PagerSuccessEffect {
    return this.#chain.recordPage(
      page,
      Array.from(view.pages(), existing => existing.start),
    )
  }

  reset(): void {
    this.#chain.reset()
  }

  #planPath(target: number, view: PagerView, ensure: Set<number>, touch: Set<number>): void {
    if (this.#chain.terminalIndex !== undefined && target >= this.#chain.terminalIndex) return
    const covering = this.#pageCovering(target, view)
    if (covering) {
      touch.add(covering.start)
      return
    }
    if (this.#chain.hasCheckpoint(target)) {
      ensure.add(target)
      return
    }
    ensure.add(this.#chain.nearestCheckpoint(target))
  }

  #pageCovering(index: number, view: PagerView): PagerPage | undefined {
    for (const page of view.pages()) {
      if (page.status === 'success' && page.start <= index && index < page.start + page.rowCount) {
        return page
      }
    }
    return undefined
  }

  #pagesForRange(range: PagerRange, view: PagerView): PagerPage[] {
    const pages = new Set<PagerPage>()
    const knownEnd = Math.min(range.end, this.#chain.terminalIndex ?? view.total ?? range.end)
    let index = range.start
    while (index < knownEnd) {
      const covering = this.#pageCovering(index, view)
      if (covering) {
        pages.add(covering)
        if (covering.status !== 'success') break
        index = covering.start + covering.rowCount
        continue
      }
      const page = view.page(this.#chain.nearestCheckpoint(index))
      if (page) pages.add(page)
      break
    }
    if (pages.size === 0 && (this.#chain.terminalIndex === 0 || view.total === 0)) {
      const root = view.page(0)
      if (root) pages.add(root)
    }
    return Array.from(pages)
  }
}
