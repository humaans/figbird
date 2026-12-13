import { isIdOnlyPayload, type EventType, type MatchResult } from './queryTypes.js'

export interface WindowState {
  rows: readonly unknown[]
  skip: number
  /** The served page size, after applying any server cap. */
  limit: number | undefined
  /** False when the query has no filter, so every row of the service is in the set. */
  hasFilter?: boolean
  /** Rows hidden from the page since the server last filled it. */
  hidden?: number
  /** Absent when the server did not report a total. */
  total?: number | undefined
}

export interface WindowChange {
  type: EventType
  item: unknown
  previousItem: unknown | null
  /** The cached copy cannot establish membership before this change. */
  previousUnconfirmed?: boolean
  itemId: string
  hasItem: boolean
}

export interface WindowContext {
  matches(item: unknown): MatchResult
  compare: ((a: unknown, b: unknown) => number) | undefined
  keyOf(item: unknown): string | undefined
}

export type WindowDecision =
  | { type: 'noop' }
  | { type: 'refetch'; replaceVisible?: boolean }
  | { type: 'update'; data: readonly unknown[]; metaOp: 'added' | 'removed' | null }

/** First index whose row sorts strictly after the item; ties follow their equals. */
export function findInsertIndex(
  rows: readonly unknown[],
  item: unknown,
  compare: (a: unknown, b: unknown) => number,
): number {
  let low = 0
  let high = rows.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (compare(item, rows[middle]) < 0) high = middle
    else low = middle + 1
  }
  return low
}

/**
 * Decide what one event does to a page of a sorted, filtered set.
 *
 * A first page that isn't full holds every row of the set, so it is kept like an
 * `.all()` list. Any other page shows part of a set, and the client can't see the
 * rest: it updates a shown row in place, places a row that is new to the set inside
 * the first page, and asks the server about everything else.
 */
export function maintainWindow(
  state: WindowState,
  change: WindowChange,
  context: WindowContext,
): WindowDecision {
  const { rows, skip, limit, hasFilter = true, hidden = 0 } = state
  const { type, item, itemId, hasItem } = change
  const { matches: match, compare: cmp, keyOf } = context
  const full = limit !== undefined && rows.length + hidden >= limit
  const complete = skip === 0 && !full
  const matches = type !== 'removed' && match(item)
  if (matches === 'unknown') return { type: 'refetch', replaceVisible: hasItem }

  if (hasItem) {
    if (!matches) {
      // A page that shows part of the set has a gap only the server can fill.
      if (!complete) return { type: 'refetch' }
      return {
        type: 'update',
        data: rows.filter(row => keyOf(row) !== itemId),
        metaOp: 'removed',
      }
    }
    const index = rows.findIndex(row => keyOf(row) === itemId)
    if (index === -1) return { type: 'refetch' }
    if (!cmp || cmp(rows[index]!, item) === 0) {
      return {
        type: 'update',
        data: rows.map(row => (keyOf(row) === itemId ? item : row)),
        metaOp: null,
      }
    }
    // The row moved: across a page boundary for all the client can tell.
    if (!complete) return { type: 'refetch' }
    const without = rows.filter(row => keyOf(row) !== itemId)
    const at = findInsertIndex(without, item, cmp)
    return {
      type: 'update',
      data: [...without.slice(0, at), item, ...without.slice(at)],
      metaOp: null,
    }
  }

  if (complete) {
    if (!matches) return { type: 'noop' }
    const at = cmp ? findInsertIndex(rows, item, cmp) : rows.length
    return {
      type: 'update',
      data: [...rows.slice(0, at), item, ...rows.slice(at)],
      metaOp: 'added',
    }
  }

  // When every counted row is visible, an absent row that still doesn't
  // match cannot affect the first page, even if its history is unknown.
  if (!matches && skip === 0 && !hidden && state.total === rows.length) return { type: 'noop' }

  const wasInSet = wasInSetBefore(change, match, hasFilter)
  if (!matches) {
    // A patch outside page one can still change a reported total.
    if (wasInSet === false || (wasInSet === 'unknown' && skip === 0 && state.total === undefined))
      return { type: 'noop' }
    return { type: 'refetch' }
  }
  // Every row before the end of a first page is known, so a row can be placed in it
  // as long as an earlier copy says whether the total already counts it.
  if (skip > 0 || wasInSet === 'unknown') return { type: 'refetch' }
  const metaOp = wasInSet ? null : ('added' as const)
  // A count-only query has no positions to compare.
  if (limit !== 0 && !cmp) return { type: 'refetch' }
  const at = cmp ? findInsertIndex(rows, item, cmp) : rows.length
  if (at < rows.length) {
    return {
      type: 'update',
      data: [...rows.slice(0, at), item, ...rows.slice(at, -1)],
      metaOp,
    }
  }
  // It sorts after the page, unless it ties with the last row shown.
  if (rows.length > 0 && cmp?.(item, rows[rows.length - 1]!) === 0) return { type: 'refetch' }
  if (!metaOp) return { type: 'noop' }
  // The page may have been fetched after the change but before its event.
  // Beyond the last visible row we cannot tell which ids its total counted.
  if (state.total !== undefined && state.total > rows.length) return { type: 'refetch' }
  return { type: 'update', data: rows, metaOp }
}

/** Whether the row was in the set before this event, when an earlier copy can say. */
function wasInSetBefore(
  change: WindowChange,
  match: (item: unknown) => MatchResult,
  hasFilter: boolean,
): MatchResult {
  // An ID-only deletion proves absence now. Only the old row can say
  // whether a filtered page counted it before the deletion.
  if (change.type === 'removed' && !isIdOnlyPayload(change.item)) return match(change.item)
  const { previousItem } = change
  // A cached copy of a row only now created came from another query's fetch: it says
  // nothing about whether this page's total counts the row.
  if (change.type === 'created') return previousItem == null ? false : 'unknown'
  if (previousItem == null) return hasFilter ? 'unknown' : true
  if (change.previousUnconfirmed) return 'unknown'
  return match(previousItem)
}
