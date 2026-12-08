import type { PageContinuation } from '../adapters/queryPage.js'
import { buildCursorPageDescriptor, buildOffsetPageDescriptor, CursorChain } from './pageChain.js'
import type { QueryAST } from './queryBuilder.js'
import type { RelationalRootOverride } from './relationalQuery.js'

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

export class CursorWindowPager implements WindowPager {
  #config: WindowPagerConfig
  #chain: CursorChain

  constructor(config: WindowPagerConfig, cursorStability: 'ordering' | undefined) {
    this.#config = config
    this.#chain = new CursorChain(cursorStability)
  }

  get chainGeneration(): number {
    return this.#chain.generation
  }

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
      },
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
