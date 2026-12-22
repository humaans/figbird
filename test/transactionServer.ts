import { EventEmitter } from 'node:events'
import type { Clock } from '../lib/core/clock.js'
import type { createRng } from './fuzz-prng.js'
import { matchesQuery, sortRows, type TestItem } from './helpers.js'

export interface Row extends TestItem {
  id: number
  rank: number
  active: boolean
  title: string
  updatedAt: number
}

type Change = { id: number; patch: Partial<Row> | null }

/**
 * A database behind a queue. Transactions take their id when they start and commit in
 * any order. A read reports the snapshot it was taken at, and notifications arrive
 * late, reordered and sometimes twice.
 */
export class TransactionServer {
  readonly rows = new Map<number, Row>()
  readonly emitter = new EventEmitter()
  reads = 0
  #nextTransaction = 100n
  readonly #running = new Set<bigint>()
  readonly #clock: Clock
  readonly #rng: ReturnType<typeof createRng>
  readonly #stamped: boolean

  constructor(clock: Clock, rng: ReturnType<typeof createRng>, stamped: boolean) {
    this.#clock = clock
    this.#rng = rng
    this.#stamped = stamped
    for (let id = 1; id <= 6; id++)
      this.rows.set(id, { id, rank: id * 10, active: id % 3 !== 0, title: 'new', updatedAt: 1 })
  }

  #wait(ms: number): Promise<void> {
    return new Promise(resolve => this.#clock.setTimeout(resolve, ms))
  }

  #snapshot(): string {
    const running = [...this.#running].sort((a, b) => (a < b ? -1 : 1))
    return `${running[0] ?? this.#nextTransaction}:${this.#nextTransaction}:${running.join(',')}`
  }

  async #read(answer: () => unknown): Promise<unknown> {
    this.reads++
    const [out, query, back] = [10 + this.#rng.int(80), this.#rng.int(30), 10 + this.#rng.int(200)]
    await this.#wait(out)
    const $snapshot = this.#snapshot()
    // A commit can land between taking the snapshot and running the query.
    await this.#wait(query)
    const result = structuredClone(answer())
    await this.#wait(back)
    if (result === undefined) throw Object.assign(new Error('missing'), { code: 404 })
    return this.#stamped ? { $snapshot, result } : result
  }

  /** Resolves with the changed rows once the transaction has committed. */
  async write(changes: readonly Change[]): Promise<Row[]> {
    await this.#wait(10 + this.#rng.int(50))
    // The application reads its clock before the write waits for a row lock.
    const updatedAt = this.#clock.now()
    const transactionId = this.#nextTransaction++
    this.#running.add(transactionId)
    await this.#wait(this.#rng.int(150))
    const snapshot = this.#snapshot()
    this.#running.delete(transactionId)
    const changed: Row[] = []
    for (const { id, patch } of changes) {
      const before = this.rows.get(id)
      if (!patch && !before) continue
      const row: Row = {
        ...(before ?? { id, rank: id * 10, active: true, title: 'new' }),
        ...patch,
        updatedAt,
      }
      if (patch) this.rows.set(id, row)
      else this.rows.delete(id)
      changed.push(row)
      const type = !patch ? 'removed' : before ? 'patched' : 'created'
      for (let copies = this.#rng.bool(0.1) ? 2 : 1; copies > 0; copies--) {
        // A large fan-out sends only the id.
        const item = this.#rng.bool(0.15) && type !== 'removed' ? { id } : { ...row }
        this.#clock.setTimeout(
          () =>
            this.emitter.emit(
              type,
              item,
              undefined,
              this.#stamped ? { id: String(transactionId), snapshot } : undefined,
            ),
          20 + this.#rng.int(this.#rng.bool(0.3) ? 3000 : 300),
        )
      }
    }
    return changed
  }

  list(query: Record<string, unknown>): {
    data: Row[]
    total: number
    limit: number
    skip: number
  } {
    const { $skip = 0, $limit = 1000, $sort, ...filters } = query
    const [skip, limit] = [Number($skip), Number($limit)]
    const all = sortRows(
      [...this.rows.values()].filter(row => matchesQuery(row, filters)),
      { ...($sort as object | undefined), id: 1 } as Record<string, 1 | -1>,
    )
    return { data: all.slice(skip, skip + limit), total: all.length, limit, skip }
  }

  readonly service = {
    find: ({ query = {} }: { query?: Record<string, unknown> } = {}) => {
      const filters = { ...query }
      delete filters.__meta
      return this.#read(() => this.list(filters))
    },
    get: (id: number) => this.#read(() => this.rows.get(Number(id))),
    patch: async (id: number, patch: Partial<Row>) => {
      const [row] = await this.write([{ id: Number(id), patch }])
      await this.#wait(10 + this.#rng.int(200))
      return row
    },
    on: (type: string, fn: (...args: unknown[]) => void) => void this.emitter.on(type, fn),
    off: (type: string, fn: (...args: unknown[]) => void) => void this.emitter.off(type, fn),
  }
}
