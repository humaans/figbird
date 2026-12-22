import type { ChangeTransaction, SeesTransaction } from './adapter.js'

/**
 * Read the text form of Postgres's `pg_current_snapshot()`: `xmin:xmax:running`.
 * A transaction is visible when it started before `xmax` and was no longer running.
 */
export function parseSnapshot(snapshot: unknown): SeesTransaction | undefined {
  const match = typeof snapshot === 'string' && /^(\d+):(\d+):([\d,]*)$/.exec(snapshot)
  if (!match) return undefined
  const xmax = BigInt(match[2]!)
  const running = new Set(match[3]!.split(','))
  return id => /^\d+$/.test(id) && BigInt(id) < xmax && !running.has(id)
}

/** Read `{ id, snapshot }`, where the snapshot was taken after the transaction's writes. */
export function parseTransaction(value: unknown): ChangeTransaction | undefined {
  if (typeof value !== 'object' || value === null || !('id' in value) || !('snapshot' in value))
    return undefined
  const { id } = value
  const before = parseSnapshot(value.snapshot)
  if (typeof id !== 'string' || !before) return undefined
  return { id, sees: other => other === id || before(other) }
}

/** Ask the server to say what its answer has seen. */
export function requestSnapshot<T extends { query?: unknown }>(params: T | undefined): T {
  const query = (params?.query ?? {}) as Record<string, unknown>
  return {
    ...params,
    query: { ...query, __meta: { ...(query.__meta as object | undefined), snapshot: true } },
  } as T
}

/** A server that doesn't support snapshots replies without the wrapper. */
export function readSnapshot(raw: unknown): { result: unknown; sees?: SeesTransaction } {
  if (typeof raw !== 'object' || raw === null || !('$snapshot' in raw) || !('result' in raw))
    return { result: raw }
  const sees = parseSnapshot(raw.$snapshot)
  return { result: raw.result, ...(sees ? { sees } : {}) }
}

interface RowStamp {
  /** The transaction that wrote this version, when an event delivered it. */
  id?: string
  sees: SeesTransaction
}

/** Orders versions of a row by commit, which `updatedAt` can only approximate. */
export class RowStamps {
  readonly #stamps = new WeakMap<object, RowStamp>()

  set(rows: unknown, stamp: RowStamp | undefined): void {
    if (!stamp) return
    for (const row of Array.isArray(rows) ? rows : [rows])
      if (typeof row === 'object' && row !== null) this.#stamps.set(row, stamp)
  }

  /** Whether `next` is older than `current`, or undefined when the stamps can't tell. */
  isOlder(current: unknown, next: unknown): boolean | undefined {
    const before = this.#stamps.get(current as object)
    const after = this.#stamps.get(next as object)
    if (!before || !after) return undefined
    if (after.id !== undefined) return before.sees(after.id)
    return before.id !== undefined && after.sees(before.id) ? false : undefined
  }
}
