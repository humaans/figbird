import sift from 'sift'
import {
  LOCAL_QUERY_OPERATORS,
  PROJECTION_QUERY_FILTERS,
  SERVER_WINDOW_QUERY_FILTERS,
} from '../core/queryClassification.js'

export interface Query {
  [key: string]: string | number | boolean | null | undefined | Query | Query[]
}

type QueryValue = string | number | boolean | null | undefined | Query | Query[]

export interface PrepareQueryOptions {
  filters?: string[]
  operators?: string[]
}

function cleanQuery(query: QueryValue, operators: string[], filters: string[]): QueryValue {
  // Rows arrive over the wire with dates as ISO strings, so compare against that
  // form (toJSON, as the wire does: an invalid Date becomes null) — a Date operand
  // never matches a string, and would otherwise be rebuilt below as an empty object.
  if ((query as unknown) instanceof Date) {
    return (query as unknown as Date).toJSON()
  } else if (Array.isArray(query)) {
    // JSON turns undefined inside an array into null, and so does the cache key.
    return query.map(value =>
      value === undefined ? null : cleanQuery(value, operators, filters),
    ) as QueryValue
  } else if (isObject(query)) {
    const result: Query = {}

    Object.keys(query).forEach(key => {
      const value = query[key]
      // An undefined value is not part of the query: JSON and query strings drop
      // the key, so the server never filters on it, and the cache key ignores it.
      // Matching it here as "field is null" would evict rows the server returned.
      if (value === undefined) return

      if (key[0] === '$') {
        if (filters.includes(key)) {
          return
        }

        if (!operators.includes(key)) {
          throw new Error(`Invalid query parameter ${key}`)
        }
      }

      const cleaned = cleanQuery(value, operators, filters)
      // A filter UI with nothing selected builds `$or: []`. sift throws on it; it
      // constrains nothing, which is also what a query string sends.
      if ((key === '$or' || key === '$and') && Array.isArray(cleaned) && cleaned.length === 0) {
        return
      }

      defineDataProperty(result, key, cleaned)
    })

    return result
  }
  return query
}

function defineDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    })
  } else {
    target[key] = value
  }
}

function normalizeItemDates(
  value: unknown,
  ancestors?: Set<object>,
  memo?: WeakMap<object, unknown>,
): unknown {
  if (value instanceof Date) return value.toJSON()
  if (typeof value !== 'object' || value === null) return value
  if (memo?.has(value)) return memo.get(value)
  if (ancestors?.has(value)) return value

  if (Array.isArray(value)) {
    const nextAncestors = ancestors ?? new Set<object>()
    const nextMemo = memo ?? new WeakMap<object, unknown>()
    nextAncestors.add(value)
    try {
      let copy: unknown[] | null = null
      for (let i = 0; i < value.length; i++) {
        const original = value[i]
        const normalized = normalizeItemDates(original, nextAncestors, nextMemo)
        if (normalized !== original && !copy) {
          copy = value.slice(0, i)
        }
        if (copy) copy.push(normalized)
      }
      const result = copy ?? value
      nextMemo.set(value, result)
      return result
    } finally {
      nextAncestors.delete(value)
    }
  }

  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value

  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  let nextAncestors = ancestors
  let nextMemo = memo
  let addedSelf = false
  let copy: Record<string, unknown> | null = null
  try {
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!
      const original = record[key]
      let normalized: unknown
      if (original instanceof Date) {
        normalized = original.toJSON()
      } else if (typeof original === 'object' && original !== null) {
        if (!nextAncestors) nextAncestors = new Set<object>()
        if (!nextMemo) nextMemo = new WeakMap<object, unknown>()
        if (!addedSelf) {
          nextAncestors.add(value)
          addedSelf = true
        }
        normalized = normalizeItemDates(original, nextAncestors, nextMemo)
      } else {
        normalized = original
      }
      if (normalized !== original && !copy) {
        copy = {}
        for (let j = 0; j < i; j++) {
          const prevKey = keys[j]!
          defineDataProperty(copy, prevKey, record[prevKey])
        }
      }
      if (copy) defineDataProperty(copy, key, normalized)
    }
    const result = copy ?? value
    nextMemo?.set(value, result)
    return result
  } finally {
    if (addedSelf) nextAncestors!.delete(value)
  }
}

// Feathers control fields that are stripped from queries before matching, and the
// operators preserved for matching — derived from classification's canonical sets
// so "what the matcher evaluates" and "what classifies as local" cannot drift.
export const FILTERS = [...SERVER_WINDOW_QUERY_FILTERS, ...PROJECTION_QUERY_FILTERS]
export const OPERATORS = [...LOCAL_QUERY_OPERATORS]

// Removes special filters from the `query` parameters
export function prepareQuery(
  query: Query | undefined,
  options: PrepareQueryOptions = {},
): Query | undefined {
  if (!query) return query
  const { filters: additionalFilters = [], operators: additionalOperators = [] } = options
  return cleanQuery(
    query,
    OPERATORS.concat(additionalOperators),
    FILTERS.concat(additionalFilters),
  ) as Query
}

function isObject(obj: unknown): obj is Query {
  return typeof obj === 'object' && obj !== null && !Array.isArray(obj) && !(obj instanceof RegExp)
}

export function matcher<T>(
  query: Query | undefined,
  options?: PrepareQueryOptions,
): (item: T) => boolean {
  if (!query || Object.keys(query).length === 0) return () => true
  const preparedQuery = prepareQuery(query, options)
  if (!preparedQuery) return () => true
  const sifter = sift(preparedQuery)
  return (item: T) => sifter(normalizeItemDates(item) as T)
}
