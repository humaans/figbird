import type { MatchResult, PreviousRows } from './queryTypes.js'

export interface CustomOperatorContext {
  /** Resolved transport path, including when the schema uses a different name. */
  serviceName: string
}

/** Compile one top-level query operand into an exact row predicate. */
export type CustomOperator<TItem = unknown> = (
  operand: unknown,
  context: CustomOperatorContext,
) => (item: TItem) => boolean

export type ServiceOperators<TItem = unknown> = Readonly<
  Record<string, 'server' | CustomOperator<TItem>>
>

export type ServicePolicy = 'server' | ServiceOperators

type Matcher<R> = (item: unknown, before?: PreviousRows) => R

/** The schema and legacy adapter registrations share the same AND semantics. */
export function matchOperators<R extends MatchResult>(
  query: Record<string, unknown> | undefined,
  serviceName: string,
  lookup: (key: string) => CustomOperator | undefined,
  compile: (rest: Record<string, unknown> | undefined) => Matcher<R>,
): Matcher<R | false> {
  const predicates: Array<(item: unknown) => boolean> = []
  let rest: Record<string, unknown> | undefined
  for (const [key, operand] of Object.entries(query ?? {})) {
    if (operand === undefined) continue
    const operator = lookup(key)
    if (!operator) continue
    predicates.push(operator(operand, { serviceName }))
    rest ??= { ...query }
    delete rest[key]
  }
  if (!rest) return compile(query)
  const base = compile(rest)
  return (item, before) => {
    if (item == null) return false
    const result = base(item, before)
    return result !== false && predicates.every(test => test(item)) && result
  }
}
