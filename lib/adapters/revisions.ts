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
  readonly #writes = new WeakMap<object, string>()
  constructor(enabled: boolean | ((name: string) => boolean)) {
    this.enabled = typeof enabled === 'function' ? enabled : () => enabled
  }

  observe(service: string, value: unknown): string | undefined {
    const revision = revisionOf(value)
    if (revision !== undefined && !this.behind(service, revision))
      this.#floor.set(service, BigInt(revision))
    return revision
  }

  behind(service: string, revision: string): boolean {
    return BigInt(revision) < (this.#floor.get(service) ?? 0n)
  }

  needsRead(service: string, item: unknown): boolean {
    if (!this.enabled(service)) return false
    const revision = record(item) ? this.#writes.get(item) : undefined
    return revision === undefined || this.behind(service, revision)
  }

  read(service: string, raw: unknown): { data: unknown; revision?: string } {
    if (!record(raw) || !record(raw.__figbird) || !('result' in raw)) return { data: raw }
    const revision = this.observe(service, raw.__figbird.revision)
    if (raw.__figbird.unstable || revision === undefined || this.behind(service, revision))
      throw new ChangedDuringRead(service)
    return { data: raw.result, revision }
  }

  write(service: string, raw: unknown): unknown {
    if (!record(raw) || !record(raw.__figbird) || !('result' in raw)) return raw
    const revision = this.observe(service, raw.__figbird.revision)
    if (revision !== undefined) {
      for (const item of Array.isArray(raw.result) ? raw.result : [raw.result])
        if (record(item)) this.#writes.set(item, revision)
    }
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
