import { hashObject } from './hash.js'
import type { MethodArgs, MethodData } from './mutations.js'
import type { Schema, ServiceQueries, ServiceNames } from './schema.js'

declare const customQueryResult: unique symbol

/**
 * An inert custom query. Its arguments are copied when it is built, so the values its
 * cache key describes are the values every fetch sends.
 */
export class CustomQuery<S extends Schema, TResult> {
  // Carries the result type without adding a runtime field.
  declare readonly [customQueryResult]: TResult
  readonly #key: string
  readonly #args: readonly unknown[]

  constructor(
    readonly schema: S,
    readonly serviceName: string,
    readonly method: string,
    args: unknown[],
  ) {
    // Validates the arguments as plain data before they are copied.
    this.#key = `cq/${hashObject({ serviceName, method, args: argumentKey(args) })}`
    this.#args = structuredClone(args)
  }

  /** A defensive copy of the arguments this query was built with. */
  get args(): readonly unknown[] {
    return structuredClone(this.#args) as readonly unknown[]
  }

  /** A fresh copy for one dispatch, since transports and hooks may modify what they are given. */
  dispatchArgs(): unknown[] {
    return structuredClone(this.#args) as unknown[]
  }

  hash(): string {
    return this.#key
  }
}

export type CustomQueryMethods<
  S extends Schema,
  N extends ServiceNames<S>,
> = string extends keyof ServiceQueries<S, N>
  ? Record<never, never>
  : {
      readonly [M in keyof ServiceQueries<S, N> & string]: (
        ...args: MethodArgs<ServiceQueries<S, N>[M]>
      ) => CustomQuery<S, MethodData<ServiceQueries<S, N>[M]>>
    }

/** Tagged values distinguish omitted/undefined arguments from null without changing transport arguments. */
function argumentKey(value: unknown, ancestors = new Set<object>(), orderedKeys = false): unknown {
  if (value === undefined) return ['undefined']
  if (value === null) return ['null']
  if (typeof value === 'string' || typeof value === 'boolean') return [typeof value, value]
  if (typeof value === 'number' && Number.isFinite(value))
    return ['number', Object.is(value, -0) ? '-0' : String(value)]
  if (value instanceof Date && Number.isFinite(value.getTime()))
    return ['date', value.toISOString()]
  if (typeof value !== 'object' || ancestors.has(value))
    throw new TypeError('Custom query arguments must be acyclic plain data, undefined, or Dates')
  ancestors.add(value)
  try {
    if (Array.isArray(value))
      return ['array', Array.from(value, item => argumentKey(item, ancestors))]
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
      throw new TypeError('Custom query arguments must be plain data')
    if (Object.getOwnPropertySymbols(value).length > 0)
      throw new TypeError('Custom query arguments cannot have symbol keys')
    const keys = Object.keys(value)
    if (!orderedKeys) keys.sort()
    return [
      'object',
      keys.map(key => [key, argumentKey(Reflect.get(value, key), ancestors, key === '$sort')]),
    ]
  } finally {
    ancestors.delete(value)
  }
}
