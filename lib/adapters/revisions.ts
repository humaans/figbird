import type { FeathersParams } from './feathers.js'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function revisionOf(value: unknown): string | undefined {
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value) ? value : undefined
}

export class ChangedDuringRead extends Error {
  constructor(service: string) {
    super(`figbird: ${service} changed during the read`)
  }
}

export function withRevision(params: unknown): FeathersParams {
  const source = record(params) ? params : {}
  const query = record(source.query) ? source.query : {}
  const meta = record(query.__meta) ? query.__meta : {}
  return { ...source, query: { ...query, __meta: { ...meta, figbirdRevisions: 1 } } }
}

/** One adapter belongs to one authenticated data scope. This floor can reject
 * an old answer. Only an individual query's own read can cover a notification. */
export class FeathersRevisions {
  readonly enabled: (name: string) => boolean
  readonly #floor = new Map<string, bigint>()
  // Only patches following a stamped read can be applied as ordinary rows.
  // A newer answer replaces this set before any buffered event is committed.
  readonly #patches = new Map<string, WeakSet<object>>()
  readonly #rows = new WeakMap<object, string>()
  constructor(enabled: boolean | ((name: string) => boolean)) {
    this.enabled = typeof enabled === 'function' ? enabled : () => enabled
  }

  observe(service: string, value: unknown): string | undefined {
    const revision = revisionOf(value)
    if (revision !== undefined && !this.behind(service, revision))
      this.#floor.set(service, BigInt(revision))
    return revision
  }

  notification(service: string, item: unknown, stamp: unknown, complete: boolean) {
    const previous = this.#floor.get(service)
    const revision = this.observe(service, stamp)
    if (revision === undefined) {
      this.#patches.delete(service)
    } else if (previous !== undefined && BigInt(revision) > previous) {
      const patches = this.#patches.get(service)
      if (
        complete &&
        patches &&
        BigInt(revision) === previous + 1n &&
        record(item) &&
        !Array.isArray(item)
      ) {
        this.#remember(item, revision)
        patches.add(item)
      } else this.#patches.delete(service)
    }
    return revision
  }

  canMerge(service: string, item: unknown, revision: string): boolean {
    return (
      record(item) &&
      this.#rows.get(item) === revision &&
      this.#patches.get(service)?.has(item) === true
    )
  }

  behind(service: string, revision: string): boolean {
    return BigInt(revision) < (this.#floor.get(service) ?? 0n)
  }

  rowRevision(item: unknown): string | undefined {
    return record(item) ? this.#rows.get(item) : undefined
  }

  needsRead(service: string, item: unknown): boolean {
    if (!this.enabled(service)) return false
    const revision = this.rowRevision(item)
    return revision === undefined || this.behind(service, revision)
  }

  older(current: unknown, next: unknown): boolean | undefined {
    const before = record(current) ? this.#rows.get(current) : undefined
    const after = record(next) ? this.#rows.get(next) : undefined
    if (before === undefined || after === undefined) return undefined
    return BigInt(after) < BigInt(before)
  }

  #remember(data: unknown, revision: string): void {
    for (const item of Array.isArray(data) ? data : [data])
      if (record(item)) this.#rows.set(item, revision)
  }

  read(service: string, raw: unknown, find = false): { data: unknown; revision?: string } {
    this.#patches.delete(service)
    if (!record(raw) || !record(raw.__figbird) || !('result' in raw)) return { data: raw }
    const revision = this.observe(service, raw.__figbird.revision)
    if (raw.__figbird.unstable || revision === undefined || this.behind(service, revision))
      throw new ChangedDuringRead(service)
    this.#patches.set(service, new WeakSet())
    const result = raw.result
    this.#remember(
      find && record(result) && Array.isArray(result.data) ? result.data : result,
      revision,
    )
    return { data: result, revision }
  }

  write(service: string, raw: unknown): unknown {
    this.#patches.delete(service)
    if (!record(raw) || !record(raw.__figbird) || !('result' in raw)) return raw
    const revision = this.observe(service, raw.__figbird.revision)
    if (revision !== undefined) this.#remember(raw.result, revision)
    return raw.result
  }
}

/** A multi-page answer has to describe one cut of the service. */
export function includePage(
  service: string,
  result: { revision?: string },
  page: { revision?: string },
  first: boolean,
): void {
  if (first) {
    if (page.revision !== undefined) result.revision = page.revision
  } else if (result.revision !== page.revision) throw new ChangedDuringRead(service)
}
