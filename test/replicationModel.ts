/** Deliberately slow specification. No imports from the cache, transport or matcher. */
export interface RecordValue {
  id: number
  rank: number
  active: boolean
  updatedAt: number
}

export function row(id: number, fields: Partial<RecordValue> = {}): RecordValue {
  return { id, rank: id, active: true, updatedAt: 1, ...fields }
}

export type Edit = { id: number; patch: Partial<RecordValue> | null }
export type Step = 'left' | 'right' | 'event' | 'reply' | 'removed' | 'created'

/** All linear extensions of the given independent chains. */
export function* interleave<T>(...chains: readonly (readonly T[])[]): Generator<T[]> {
  if (chains.every(chain => !chain.length)) {
    yield []
    return
  }
  for (const [i, chain] of chains.entries()) {
    if (!chain.length) continue
    const rest = chains.map((pending, j) => (i === j ? pending.slice(1) : pending))
    for (const tail of interleave(...rest)) yield [chain[0]!, ...tail]
  }
}

function apply(rows: readonly RecordValue[], { id, patch }: Edit): RecordValue[] {
  if (patch === null) return rows.filter(r => r.id !== id)
  if (!rows.some(r => r.id === id)) return [...rows, row(id, patch)]
  return rows.map(r => (r.id === id ? { ...r, ...patch } : r))
}

/** The server owns the ordered base. Rebuild the screen from scratch on every read.
 * A reply acknowledges an intent. Only committing to the server changes its rows. */
export class ReferenceScreen {
  #rows = [1, 2, 3, 4].map(id => row(id))
  #pending = new Map<number, Edit>()
  #revision = 0
  get revision() {
    return this.#revision
  }
  get server() {
    return this.#rows.map(item => ({ ...item }))
  }
  begin(token: number, edit: Edit) {
    this.#pending.set(token, edit)
  }
  settle(token: number) {
    this.#pending.delete(token)
  }
  commit(...edits: Edit[]) {
    this.#rows = edits.reduce(apply, this.#rows)
    this.#revision++
  }
  get visible() {
    return [...this.#pending.values()].reduce(apply, this.server)
  }
  page(skip = 0, limit = Infinity, sorted = true) {
    const members = this.visible.filter(item => item.active)
    if (sorted) members.sort((a, b) => a.rank - b.rank || a.id - b.id)
    return { ids: members.slice(skip, skip + limit).map(item => item.id), total: members.length }
  }
}
