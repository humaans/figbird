import type { PageCursor, PageInfo } from './adapter.js'

export type PageContinuation =
  | { kind: 'done' }
  | { kind: 'offset'; offset: number }
  | { kind: 'cursor'; cursor: PageCursor }

/** The engine's page view, independent of the adapter's metadata envelope. */
export interface QueryPage {
  rows: unknown[]
  /** Request stamp for replacing a paginated result after a deletion. */
  sentAt?: number
  hiddenRows?: number
  total: number | undefined
  continuation: PageContinuation
}

export const EMPTY_PAGE: QueryPage = { rows: [], total: undefined, continuation: { kind: 'done' } }

/**
 * The page size the server actually served. Feathers caps a requested `$limit` at
 * `paginate.max` and reports the effective limit, so a full capped page is not the
 * last one; the requested limit stands in when the server reports none.
 */
export function servedLimit(meta: unknown, requested: unknown): number | undefined {
  const reported = meta && typeof meta === 'object' && 'limit' in meta ? meta.limit : undefined
  if (typeof reported === 'number') return reported
  return typeof requested === 'number' ? requested : undefined
}

/**
 * The page size of a find that sent no `$limit`, when the server cut the result
 * short: a paginated service applies its default page size (`paginate.default`) and
 * reports a `total` reaching past the rows it served. Such a page is a window of
 * that size, not the complete result. Only a known total proves the cut: the
 * reported limit alone can't, since adapters fill it in for unpaginated array
 * responses, which are complete. Without a reported limit the row count stands in.
 */
export function servedPageCap(meta: unknown, rowCount: number, skip: number): number | undefined {
  const total = meta && typeof meta === 'object' && 'total' in meta ? meta.total : undefined
  if (typeof total !== 'number' || total <= skip + rowCount) return undefined
  return servedLimit(meta, rowCount)
}

/** Normalize current rows as well as fetched rows, so realtime totals stay current. */
export function queryPage({
  rows,
  hiddenRows,
  sentAt,
  meta,
  query,
  pageInfo,
  allPages,
}: {
  rows: unknown[]
  sentAt?: number | undefined
  hiddenRows?: number | undefined
  meta: unknown
  query: Record<string, unknown> | undefined
  pageInfo?: PageInfo | undefined
  allPages: boolean
}): QueryPage {
  const metadata = meta && typeof meta === 'object' ? meta : {}
  const reportedTotal = pageInfo?.total ?? ('total' in metadata ? metadata.total : undefined)
  const total = typeof reportedTotal === 'number' && reportedTotal >= 0 ? reportedTotal : undefined
  const servedRows = rows.length + (hiddenRows ?? 0)
  const page = {
    rows,
    total,
    ...(sentAt === undefined ? {} : { sentAt }),
    ...(hiddenRows ? { hiddenRows } : {}),
  }
  if (pageInfo) {
    return {
      ...page,
      continuation: pageInfo.hasMore
        ? { kind: 'cursor', cursor: pageInfo.endCursor }
        : { kind: 'done' },
    }
  }
  const limit = servedLimit(metadata, query?.$limit)
  const offset = typeof query?.$skip === 'number' ? query.$skip : 0
  return {
    ...page,
    continuation:
      !allPages && typeof limit === 'number' && limit > 0 && servedRows >= limit
        ? { kind: 'offset', offset: offset + limit }
        : { kind: 'done' },
  }
}
