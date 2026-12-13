import type { EventType, MatchResult } from './queryTypes.js'

export interface WindowState {
  rows: readonly unknown[]
  skip: number
  /** The served page size, after applying any server cap. */
  limit: number | undefined
  /** Whether the query filters rows (false = every existing row on the service already matches). */
  hasFilter?: boolean
  /** Whether the query's metadata maintains a result-set total. */
  tracksTotal?: boolean
}

export interface WindowChange {
  type: EventType
  item: unknown
  previousItem: unknown | null
  /** `previousItem` is a cached copy that may predate changes the client missed. */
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
 * Decide whether one realtime event can merge into a server window without a refetch.
 *
 * The visible rows are a contiguous run of the server result, at positions
 * `$skip .. $skip + rows.length`, and the window's predicate is locally evaluable.
 * Server-only predicates are classified as server-authoritative before this call.
 * An event's effect is provable whenever its position relative to the run's
 * boundaries is known:
 *
 * - a visible patch that keeps its membership and sort position updates in place;
 * - an underfilled window is the final page, so past-the-end inserts and visible
 *   removals resolve locally;
 * - an item sorting strictly inside the run belongs there, so insert it and evict
 *   any overflow row, which returns on the next fetch of a later window;
 * - membership changes provably beyond the window only adjust the metadata total.
 *
 * Everything unprovable refetches, including shifts before an offset page,
 * removals from a full window whose replacement row is unseen, and an unseen row
 * whose cached copy may predate changes the client missed. The caller compiles
 * the comparator from `$sort`, or from `defaultSort` matching the backend's implicit
 * order. With neither, visible patches keep their position and an underfilled
 * first page appends. Membership stays exact; order is approximate until a fetch.
 * Boundary ties refetch because the server's tiebreak decides membership there.
 * The caller applies row changes and adapter-specific metadata after the decision.
 */
export function maintainWindow(
  state: WindowState,
  change: WindowChange,
  context: WindowContext,
): WindowDecision {
  const { rows, skip, limit, hasFilter = true, tracksTotal = true } = state
  const { type, item, itemId, hasItem } = change
  const { matches: match, compare: cmp, keyOf } = context
  const full = limit !== undefined && rows.length >= limit
  let { previousItem } = change
  if (!hasItem && previousItem != null && change.previousUnconfirmed) {
    // Where an unseen row was is known only from a copy that may be out of date. An
    // underfilled first page holds every member, so there the copy is not needed.
    if (type === 'created' && !(skip === 0 && !full)) return { type: 'refetch' }
    previousItem = null
  }
  const matches = type !== 'removed' && match(item)
  const last = rows.length > 0 ? rows[rows.length - 1] : undefined
  // Is an invisible member provably past the window? An underfilled page is always
  // the final page (no matching row can exist beyond it). At skip 0 everything before
  // the window is visible, so invisible ⇒ beyond when full; at an offset we need the
  // comparator to prove it sorts after the last visible row.
  const beyondWindow = (x: unknown) =>
    full && (skip === 0 ? true : cmp !== undefined && last !== undefined && cmp(x, last) > 0)
  // Prior result-set membership: judged by the cached previous entity when there is
  // one; a removed event carries the full removed record, which serves the same
  // purpose when the row was never cached (it lived beyond the window).
  const wasMember = previousItem != null ? match(previousItem) : type === 'removed' && match(item)
  // Membership local state can't decide is unprovable by definition.
  if (matches === 'unknown' || wasMember === 'unknown') {
    return { type: 'refetch', replaceVisible: hasItem && matches !== false }
  }

  if (!hasItem) {
    if (!matches) {
      if (!wasMember) {
        // An uncached patch carries no previous values, so the row may have just left
        // the result set from before an offset window, shifting the page.
        if (previousItem == null && type !== 'created' && type !== 'removed' && skip > 0) {
          return { type: 'refetch' }
        }
        return { type: 'noop' }
      }
      // Invisible before and after — only the result-set total can be affected.
      // On an underfilled first page every matching row is already visible, so an
      // invisible removed row is already absent from our count (e.g. a realtime echo).
      if (skip === 0 && !full) return { type: 'noop' }
      if (beyondWindow(previousItem ?? item)) {
        return {
          type: 'update',
          data: rows,
          metaOp: 'removed',
        }
      }
      // Left the result set from before the window — the page shifts.
      return { type: 'refetch' }
    }

    // When a `created` event arrives for an off-page row already in the entity cache,
    // local state cannot distinguish a duplicate realtime echo from a row cached by
    // another query before this window knew about it — reconcile instead of drifting total.
    if (type === 'created' && previousItem != null && wasMember && !(skip === 0 && !full)) {
      return { type: 'refetch' }
    }
    // The item belongs to the result set now. A genuinely new create (not a duplicate
    // realtime echo of an already-counted row), a cached non-matching previous row, or
    // an uncached patch entering an underfilled first page certainly increments total.
    const metaOp =
      (type === 'created' && (previousItem == null || !wasMember)) ||
      (previousItem != null && !wasMember) ||
      (skip === 0 && !full && previousItem == null)
        ? ('added' as const)
        : null
    // An uncached patch/update can only make total unprovable on a full skip: 0
    // window when the query filters rows AND tracks a total; unfiltered windows
    // already count every existing row, and no-total windows only need exact rows.
    if (
      previousItem == null &&
      type !== 'created' &&
      (skip > 0 || (full && hasFilter && tracksTotal))
    ) {
      return { type: 'refetch' }
    }
    if (wasMember && !beyondWindow(previousItem)) {
      // It was in the result set before the window start — its move shifts the page.
      return { type: 'refetch' }
    }
    if (full && rows.length === 0) {
      // `$limit: 0` — a count-only window.
      if (metaOp === null) return { type: 'noop' }
      return { type: 'update', data: rows, metaOp }
    }
    if (!cmp) {
      if (skip > 0 || full) return { type: 'refetch' }
      // No order knowledge: membership is certain (underfilled first page = the
      // complete result set), position is approximate — append.
      return {
        type: 'update',
        data: [...rows, item],
        metaOp,
      }
    }
    if (rows.length === 0) {
      if (skip > 0) return { type: 'refetch' }
      return { type: 'update', data: [item], metaOp }
    }
    const i = findInsertIndex(rows, item, cmp)
    if (skip > 0 && cmp(item, rows[0]!) <= 0) return { type: 'refetch' } // sorts before or ties left edge
    if (i === rows.length) {
      if (!full) {
        // Underfilled window = the final page: past-the-end still belongs here.
        return {
          type: 'update',
          data: [...rows, item],
          metaOp,
        }
      }
      if (cmp(item, rows[rows.length - 1]!) === 0) {
        return { type: 'refetch' } // tied with the boundary row
      }
      // Strictly past a full window: the total changes, the visible rows don't.
      if (metaOp === null) return { type: 'noop' }
      return { type: 'update', data: rows, metaOp }
    }
    const data = [...rows.slice(0, i), item, ...rows.slice(i)]
    if (limit !== undefined && data.length > limit) {
      data.pop()
    }
    return {
      type: 'update',
      data,
      metaOp,
    }
  }

  if (!matches) {
    // A visible row leaves. On a full window the replacement row is unknown.
    if (full) return { type: 'refetch' }
    return {
      type: 'update',
      data: rows.filter(row => keyOf(row) !== itemId),
      metaOp: 'removed',
    }
  }

  // Visible and still matching: update in place unless its sort position moved.
  const index = rows.findIndex(row => keyOf(row) === itemId)
  if (index === -1) return { type: 'refetch' } // index/data disagree — reconcile
  if (!cmp || cmp(rows[index]!, item) === 0) {
    // Sort keys unchanged (or order unknown — keep the position rather than guess).
    return {
      type: 'update',
      data: rows.map(row => (keyOf(row) === itemId ? item : row)),
      metaOp: null,
    }
  }
  // The row moved: re-place it within the contiguous run.
  const without = rows.filter(row => keyOf(row) !== itemId)
  if (without.length === 0) {
    return full || skip > 0 ? { type: 'refetch' } : { type: 'update', data: [item], metaOp: null }
  }
  const i = findInsertIndex(without, item, cmp)
  if (skip > 0 && cmp(item, without[0]!) <= 0) return { type: 'refetch' } // may move before or tie left edge
  if (i === without.length && full) {
    // May move past the window while an unseen row takes its place.
    return { type: 'refetch' }
  }
  return {
    type: 'update',
    data: [...without.slice(0, i), item, ...without.slice(i)],
    metaOp: null,
  }
}
