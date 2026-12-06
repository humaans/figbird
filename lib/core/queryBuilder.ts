/**
 * Query builder for relational queries
 * Produces a Feathers-compatible AST that can be executed with relations
 */

import { CustomQuery, type CustomQueryMethods } from './customQuery.js'
import { hashObject } from './hash.js'
import { assertJunctionUnwindowed } from './relationPlan.js'
import { isPlainRecord, sameValue } from './valueEquality.js'
import { datesToIso, withoutUndefined } from './wireDates.js'
import type {
  Schema,
  ServiceNames,
  ServiceItem,
  ServiceRelationships,
  ResolveRelatedItem,
  ResolveRelatedService,
} from './schema.js'

const queryBuilderSchema = Symbol('queryBuilderSchema')

/**
 * Type-level: given a schema S and a service N, the set of relation names defined on
 * that service. Resolves to `never` when no relationships are declared for N.
 */
export type RelationNames<S extends Schema, N extends string> = keyof ServiceRelationships<S, N> &
  string

/**
 * Feathers-style query object
 */
export type FeathersQuery = Record<string, unknown>

/** Feathers-style comparison operators for a field of type V. */
export interface FieldOperators<V> {
  $in?: V[]
  $nin?: V[]
  $lt?: V
  $lte?: V
  $gt?: V
  $gte?: V
  $ne?: V
  // Server-only / adapter-specific operators ($regex, $options, $like, ...) are
  // legal on any field — they just classify the query server-authoritative.
  [operator: `$${string}`]: unknown
}

/**
 * Filter object accepted by `.where()`: known item fields are typed (value or
 * comparison operators) for autocomplete and checking, while the open index
 * signature admits everything else that is legal but not statically known —
 * dotted relational paths (`'assignee.teamId'`), server-only operators
 * (`$regex`), `$or`, and dynamically-built filter objects.
 */
export type WhereClause<TItem> = {
  [K in keyof TItem & string]?: FilterValue<TItem[K]> | FieldOperators<FilterValue<TItem[K]>>
} & Record<string, unknown>

type ElementOf<V> = V extends readonly (infer E)[] ? E : never

/**
 * Plain string fields also take a `Date`, which `.where()` sends as its ISO timestamp.
 * Array fields also accept a single element (matching any row whose array contains it,
 * matching Mongo/Feathers/sift semantics).
 */
type FilterValue<V> = (string extends V ? V | Date : V) | ElementOf<V>

/**
 * Query AST that represents a query with optional relations.
 *
 * `kind: 'find'` runs an adapter `find()` (filtered/paginated list).
 * `kind: 'get'` runs an adapter `get(resourceId)` (primary-key lookup; `NotFound`
 * is surfaced as a query error rather than an empty result).
 * `kind: 'paginate'` runs a paged `find()` accumulator: the hook starts with the
 * first page, then `loadMore()` appends additional pages of `pageSize` rows.
 * `data` is the concatenated array across all loaded pages.
 */
export type QueryOperation =
  | { kind: 'find'; cardinality: 'one' | 'many' }
  | { kind: 'get'; cardinality: 'one'; resourceId: string | number }
  | { kind: 'paginate'; cardinality: 'many'; pageSize: number; includeTotal: boolean }
  | { kind: 'all'; cardinality: 'many' }

export type QueryAST = QueryOperation & {
  service: string
  query: FeathersQuery
  related: Record<string, QueryAST>
  server?: boolean
  /** Point-in-time result: fetched once, untouched by realtime; refetch() only. */
  snapshot?: boolean
}

/**
 * Merge two .where() clauses. Successive calls AND together: new fields, and new
 * operators on a field, merge in place. Clauses that would overwrite one another —
 * two `$or` groups, or two values or operators for the same field — are both kept
 * under `$and`. Other top-level controls (`$sort`, `$select`, ...) are not filters,
 * so a later call replaces them.
 */
function mergeWhere(target: FeathersQuery, source: FeathersQuery): FeathersQuery {
  const result: FeathersQuery = { ...target }
  const and = (...clauses: unknown[]) => {
    result.$and = [...(Array.isArray(result.$and) ? result.$and : []), ...clauses]
  }

  for (const [key, sourceVal] of Object.entries(source)) {
    const targetVal = result[key]
    if (!Object.hasOwn(result, key) || sameValue(targetVal, sourceVal)) {
      result[key] = sourceVal
    } else if (key === '$and' && Array.isArray(targetVal) && Array.isArray(sourceVal)) {
      and(...sourceVal)
    } else if (key === '$or' && Array.isArray(targetVal) && Array.isArray(sourceVal)) {
      delete result.$or
      and({ $or: targetVal }, { $or: sourceVal })
    } else if (key.startsWith('$')) {
      result[key] =
        isPlainRecord(targetVal) && isPlainRecord(sourceVal)
          ? { ...targetVal, ...sourceVal }
          : sourceVal
    } else if (
      isPlainRecord(targetVal) &&
      isPlainRecord(sourceVal) &&
      isOperatorRecord(targetVal) &&
      isOperatorRecord(sourceVal) &&
      Object.keys(sourceVal).every(
        op => !Object.hasOwn(targetVal, op) || sameValue(targetVal[op], sourceVal[op]),
      )
    ) {
      result[key] = { ...targetVal, ...sourceVal }
    } else {
      delete result[key]
      and({ [key]: targetVal }, { [key]: sourceVal })
    }
  }

  return result
}

function isOperatorRecord(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value)
  return keys.length > 0 && keys.every(key => key.startsWith('$'))
}

/**
 * QueryBuilder creates a fluent interface for building relational queries.
 * Each method returns a new QueryBuilder instance (immutable).
 *
 * @example
 * ```ts
 * const query = figbird.q.issues
 *   .where({ status: 'open' })
 *   .orderBy('createdAt', 'desc')
 *   .limit(50)
 *   .related('comments', c => c.limit(10))
 * ```
 */
export class QueryBuilder<
  S extends Schema,
  TService extends string = string,
  TItem = unknown,
  // `TRelated` accumulates declared relations. Default is `{}` (rather than
  // `Record<string, never>`) so `keyof TRelated` resolves to `never` until a relation is
  // declared — without that, `Omit<TItem, keyof TRelated>` would silently strip every
  // field from `TItem` because `Record<string, never>`'s `keyof` is `string`.
  TRelated extends object = {},
  TCardinality extends 'one' | 'many' = 'many',
  TKind extends 'find' | 'get' | 'paginate' | 'all' = 'find',
> {
  readonly #state: QueryAST
  readonly [queryBuilderSchema]: S
  #hash: string | null = null

  // Two call-site shapes only: fresh builders (no state — the defaults literal) and
  // derivations (a complete next state). No partial mode: a call site that dropped
  // fields would silently reset them; requiring the full state makes that a compile
  // error instead.
  constructor(schema: S, service: string, state?: QueryAST) {
    this[queryBuilderSchema] = schema
    this.#state = state ?? {
      service,
      kind: 'find',
      query: {},
      cardinality: 'many',
      related: {},
      server: false,
      snapshot: false,
    }
  }

  /**
   * Returns the stable hash of this query (for React memoization). Computed lazily
   * and cached — `#state` never mutates after construction, and chained derivations
   * (`.where().orderBy()...`) would otherwise serialize every intermediate builder
   * whose hash is never read.
   */
  hash(): string {
    return (this.#hash ??= hashObject(this.#state))
  }

  /**
   * Returns the AST representation of this query
   */
  toAST(): QueryAST {
    const { server, snapshot, ...ast } = this.#state
    return {
      ...ast,
      ...(server ? { server: true } : {}),
      ...(snapshot ? { snapshot: true } : {}),
    }
  }

  /**
   * Merge a Feathers query object into the current query.
   * Multiple calls AND together; a field constrained twice keeps both conditions
   * under `$and`.
   *
   * On a `find` builder these are the filter; on a `.get(id)` builder they ride
   * along as `params.query` to the get endpoint (rare conditions, `$select`, ...).
   */
  where<K extends 'find' | 'get'>(
    this: QueryBuilder<S, TService, TItem, TRelated, TCardinality, K>,
    query: WhereClause<TItem>,
  ): QueryBuilder<S, TService, TItem, TRelated, TCardinality, K> {
    return new QueryBuilder(this[queryBuilderSchema], this.#state.service, {
      ...this.#state,
      // A Date operand would never match the ISO strings rows carry, and would
      // merge as an empty object. An undefined value never reaches the server, so
      // it must not reach the AST either, where it would read as "field is null".
      query: mergeWhere(this.#state.query, withoutUndefined(datesToIso(query)) as FeathersQuery),
    }) as QueryBuilder<S, TService, TItem, TRelated, TCardinality, K>
  }

  /**
   * Add a sort clause
   * Multiple calls accumulate sort fields, in call order of precedence. Re-sorting a
   * field that is already present changes its direction but keeps its precedence.
   */
  orderBy(
    this: QueryBuilder<S, TService, TItem, TRelated, TCardinality, 'find'>,
    // `(string & {})` keeps autocomplete for known item fields without rejecting
    // computed/server-side fields.
    // oxlint-disable-next-line @typescript-eslint/no-empty-object-type
    field: (keyof TItem & string) | (string & {}),
    direction: 'asc' | 'desc' = 'asc',
  ): QueryBuilder<S, TService, TItem, TRelated, TCardinality, 'find'> {
    const currentSort = (this.#state.query.$sort as Record<string, number>) ?? {}
    return new QueryBuilder(this[queryBuilderSchema], this.#state.service, {
      ...this.#state,
      query: {
        ...this.#state.query,
        $sort: {
          ...currentSort,
          [field]: direction === 'asc' ? 1 : -1,
        },
      },
    })
  }

  /**
   * Set the query limit
   */
  limit(
    this: QueryBuilder<S, TService, TItem, TRelated, TCardinality, 'find'>,
    n: number,
  ): QueryBuilder<S, TService, TItem, TRelated, TCardinality, 'find'> {
    return new QueryBuilder(this[queryBuilderSchema], this.#state.service, {
      ...this.#state,
      query: {
        ...this.#state.query,
        $limit: n,
      },
    })
  }

  /**
   * Set the query skip/offset
   */
  skip(
    this: QueryBuilder<S, TService, TItem, TRelated, TCardinality, 'find'>,
    n: number,
  ): QueryBuilder<S, TService, TItem, TRelated, TCardinality, 'find'> {
    return new QueryBuilder(this[queryBuilderSchema], this.#state.service, {
      ...this.#state,
      query: {
        ...this.#state.query,
        $skip: n,
      },
    })
  }

  /**
   * Treat this query node as server-maintained.
   *
   * Use this when membership, ordering, or values depend on server-side logic that
   * cannot be proven locally. Realtime events from this service will refetch active
   * queries and mark inactive cached queries pending for the next subscription.
   */
  server<TServerKind extends 'find' | 'get'>(
    this: QueryBuilder<S, TService, TItem, TRelated, TCardinality, TServerKind>,
  ): QueryBuilder<S, TService, TItem, TRelated, TCardinality, TServerKind> {
    return new QueryBuilder(this[queryBuilderSchema], this.#state.service, {
      ...this.#state,
      server: true,
    })
  }

  /**
   * Freeze this query as a point-in-time result: it fetches once and then ignores
   * realtime entirely — no merges, no event-triggered refetches — for the root and
   * every relation under it. `refetch()` is the only way it moves. Snapshot-ness is
   * part of the query's identity: a frozen and a live read of the same filters do
   * not share a cache entry.
   *
   * Use for audit/export views, diff screens, or "results as of when you searched".
   */
  snapshot(
    this: QueryBuilder<S, TService, TItem, TRelated, TCardinality, 'find'>,
  ): QueryBuilder<S, TService, TItem, TRelated, TCardinality, 'find'> {
    return new QueryBuilder(this[queryBuilderSchema], this.#state.service, {
      ...this.#state,
      snapshot: true,
    })
  }

  /**
   * Fetch a single entity by primary key — `GET /:service/:id`. The result is the
   * item with any declared relations attached (typed `T | null`: a cold fetch of a
   * missing row enters the error state, mirroring `service.get(id)` semantics, while
   * realtime removal of the row nulls the data). For "the first match of a filter,
   * if any", use `.where(...).limit(1)` — the find-semantics spelling.
   *
   * Only callable on a fresh service builder. `.where()` may be chained after it —
   * the conditions ride along as `params.query` to the get endpoint — as may
   * `.related()` and `.server()`. Windowing/ordering (`.orderBy`/`.limit`/`.skip`) and
   * `.snapshot` are find-only.
   */
  get(
    this: QueryBuilder<S, TService, TItem, TRelated, TCardinality, 'find'>,
    resourceId: string | number,
    // The reset TRelated must be `{}`, not `Record<string, never>` — the latter's
    // `keyof` is `string`, so a later `.related()` would `Omit` every field from
    // TItem (see the TRelated type-parameter comment on the class).
  ): QueryBuilder<S, TService, TItem, {}, 'one', 'get'> {
    return new QueryBuilder(this[queryBuilderSchema], this.#state.service, {
      service: this.#state.service,
      kind: 'get',
      resourceId,
      query: {},
      cardinality: 'one',
      related: {},
      server: false,
      snapshot: false,
    }) as QueryBuilder<S, TService, TItem, {}, 'one', 'get'>
  }

  /**
   * Switch this query into infinite-scroll / accumulator mode. The hook returns a
   * standard `data` array plus `loadMore()`, `hasMore`, `isLoadingMore`, and (when
   * `includeTotal: true`) a `total` field. Each call to `loadMore()` appends the
   * next `pageSize` rows to `data`.
   *
   * Realtime events on the underlying service refetch the loaded pages — local merge
   * on a paginated/sorted window is unsafe (an inserted row might displace the page
   * boundary), so the source of truth stays the server. The store's batching window
   * coalesces bursts of events into a single refetch.
   *
   * Composable with `.where`, `.orderBy`, and `.related` (chain those *before* calling
   * `.paginate`). Once `.paginate` is applied, additional filtering/ordering builders
   * are blocked at the type level — call `.related()` afterwards if you need to attach
   * relations.
   */
  paginate(
    this: QueryBuilder<S, TService, TItem, TRelated, TCardinality, 'find'>,
    options: { pageSize: number; includeTotal?: boolean },
  ): QueryBuilder<S, TService, TItem, TRelated, 'many', 'paginate'> {
    if (!Number.isInteger(options.pageSize) || options.pageSize <= 0) {
      throw new Error(`paginate(): pageSize must be a positive integer, got ${options.pageSize}`)
    }
    return new QueryBuilder(this[queryBuilderSchema], this.#state.service, {
      ...this.#state,
      kind: 'paginate',
      cardinality: 'many',
      pageSize: options.pageSize,
      includeTotal: options.includeTotal ?? false,
    }) as QueryBuilder<S, TService, TItem, TRelated, 'many', 'paginate'>
  }

  /**
   * Fetch every row matching this query — the exhaustive verb. All pages are
   * drained, so the server's default page cap never silently truncates the result,
   * and the query classifies local-exact (realtime events merge into the complete
   * set instead of triggering refetches).
   *
   * Unfiltered, it doubles as the reference-data preload (locations, currencies,
   * roles, policies): on success the service is marked *fully materialized*, and
   * any later matcher-decidable find against it — including sorted/limited
   * windows — is answered locally from the cache with no network roundtrip.
   *
   * Filtered (`.where(...).all()`), it fetches the complete slice. Completeness
   * holds for *this exact query* only — it does not materialize the service, and
   * narrower reads (a subset of the filter) are separate queries that fetch on
   * their own.
   *
   * Windowing contradicts "all": `.limit()`/`.skip()` cannot be combined with it
   * (use `.paginate()` for incremental loading). `.orderBy()` is fine — order
   * doesn't affect completeness. Chain `.where()`/`.orderBy()` *before* `.all()`;
   * `.related()` may be chained after to preload joined sets.
   *
   * The schema author is responsible for reaching for it only where the matching
   * row count is bounded. Typically paired with preparation at the app shell:
   * ```ts
   * prepare(defineQuery(() => q.locations.all()))
   * ```
   */
  all(
    this: QueryBuilder<S, TService, TItem, TRelated, TCardinality, 'find'>,
  ): QueryBuilder<S, TService, TItem, TRelated, 'many', 'all'> {
    if ('$limit' in this.#state.query || '$skip' in this.#state.query) {
      throw new Error(
        'all(): cannot be combined with .limit()/.skip() — "all" fetches every matching row. ' +
          'Drop the window, or use .paginate() for incremental loading.',
      )
    }
    return new QueryBuilder(this[queryBuilderSchema], this.#state.service, {
      ...this.#state,
      kind: 'all',
      cardinality: 'many',
    }) as QueryBuilder<S, TService, TItem, TRelated, 'many', 'all'>
  }

  /**
   * Include a related entity/entities. The relation must exist on the schema — the
   * autocomplete suggests only names defined for this service, and the resulting item
   * type (including cardinality) is inferred automatically.
   *
   * @param name   - The name of the relation, as defined on the schema.
   * @param refine - Optional callback to refine the related query (e.g. add filters,
   *                 limits, nested relations).
   */
  related<RelName extends RelationNames<S, TService>, TRefinedRelated extends object = {}>(
    name: RelName,
    // Inner builder is typed over the destination service so that `c.related(...)` inside
    // the refine callback autocompletes to the destination's relations.
    refine?: (
      builder: QueryBuilder<
        S,
        ResolveRelatedService<S, TService, RelName>,
        ServiceItem<S, ResolveRelatedService<S, TService, RelName>>
      >,
    ) => QueryBuilder<
      S,
      ResolveRelatedService<S, TService, RelName>,
      ServiceItem<S, ResolveRelatedService<S, TService, RelName>>,
      TRefinedRelated,
      // oxlint-disable-next-line @typescript-eslint/no-explicit-any
      any
    >,
  ): QueryBuilder<
    S,
    TService,
    TItem,
    TRelated & Record<RelName, ResolveRelatedItem<S, TService, RelName, TRefinedRelated>>,
    TCardinality,
    TKind
  > {
    // Look up the relationship definition from schema. The schema is fixed at
    // construction and typed callers can't get this wrong, so an unknown name is
    // always a bug in an untyped caller — fail fast at the call site instead of
    // building a plausible-but-empty relation the runtime would warn about again.
    const relationships = this[queryBuilderSchema].relationships ?? {}
    const serviceRelations = relationships[this.#state.service]
    const relDef = serviceRelations?.[name]
    if (!relDef) {
      throw new Error(
        `figbird: relationship "${name}" is not defined for service "${this.#state.service}". ` +
          `Available relationships: ${serviceRelations ? Object.keys(serviceRelations).join(', ') : 'none'}`,
      )
    }

    // Create a builder for the related service
    // oxlint-disable-next-line @typescript-eslint/no-explicit-any
    const relatedBuilder = new QueryBuilder<S, string, any>(
      this[queryBuilderSchema],
      relDef.destService,
    )

    // Apply refinement if provided
    const refinedBuilder = refine ? refine(relatedBuilder) : relatedBuilder

    // Use the relationship's cardinality on the AST.
    // 'embedded' is a relation-declaration concept (parent carries a list of ids); the
    // result shape is still an array, so it maps to 'many' on the AST.
    const relatedAST = refinedBuilder.toAST()
    if (relatedAST.kind !== 'find') {
      throw new Error('related(): refinements must return a find query')
    }
    relatedAST.cardinality = relDef.cardinality === 'one' ? 'one' : 'many'
    assertJunctionUnwindowed(name, relDef)

    return new QueryBuilder(this[queryBuilderSchema], this.#state.service, {
      ...this.#state,
      related: {
        ...this.#state.related,
        [name]: relatedAST,
      },
    }) as QueryBuilder<
      S,
      TService,
      TItem,
      TRelated & Record<RelName, ResolveRelatedItem<S, TService, RelName, TRefinedRelated>>,
      TCardinality,
      TKind
    >
  }
}

/**
 * Type for the query builder proxy that provides service accessors. Each accessor
 * threads the service name literal through so `.related()` can infer related item
 * types from the schema on the call site.
 */
export type QueryBuilderProxy<S extends Schema> = {
  <K extends ServiceNames<S>>(
    serviceName: K,
  ): QueryBuilder<S, K & string, ServiceItem<S, K>> & CustomQueryMethods<S, K>
  (serviceName: string): QueryBuilder<S, string, unknown>
} & {
  [K in ServiceNames<S>]: QueryBuilder<S, K & string, ServiceItem<S, K>> & CustomQueryMethods<S, K>
}

/**
 * Creates a proxy that generates QueryBuilder instances for each service
 */
export function createQueryBuilderProxy<S extends Schema>(schema: S): QueryBuilderProxy<S> {
  const create = (serviceName: string) => {
    const builder = new QueryBuilder(schema, serviceName)
    return new Proxy(builder, {
      get(target, prop) {
        if (typeof prop === 'symbol' || prop in target) {
          const member = Reflect.get(target, prop, target)
          // Methods use private fields and must retain the real builder receiver.
          return typeof member === 'function' ? member.bind(target) : member
        }
        if (prop === 'then' || prop === 'toJSON') return undefined
        if (!Object.hasOwn(schema.services[serviceName]?.queryMethods ?? {}, prop)) return undefined
        return (...args: unknown[]) => new CustomQuery(schema, serviceName, prop, args)
      },
    })
  }

  return new Proxy(create as QueryBuilderProxy<S>, {
    apply(_, _thisArg, [serviceName]: [string]) {
      return create(serviceName)
    },
    get(target, serviceName: string | symbol) {
      if (typeof serviceName === 'symbol') {
        return Reflect.get(target, serviceName)
      }
      if (!Object.hasOwn(schema.services, serviceName) && serviceName in target) {
        return Reflect.get(target, serviceName)
      }
      return create(serviceName)
    },
  })
}

/** Whether a builder was created from this exact schema object. @internal */
export function queryBuilderUsesSchema(builder: object, schema: Schema): boolean {
  return builder instanceof QueryBuilder && builder[queryBuilderSchema] === schema
}

/**
 * Merge declared relations into the base row, with relations *overriding* same-named
 * fields. This matters for `embed`, where the parent typically carries an id list under
 * the same key the relation expands into (e.g. `membersPreview: number[]` becomes
 * `membersPreview: Person[]` once `.related('membersPreview')` runs).
 *
 * Distribute over each union member so `Omit` preserves discriminators and
 * variant-specific fields. Without this conditional, even `Omit<TItem, never>`
 * collapses a union into its shared properties.
 *
 * Default `TRelated = {}` makes `keyof TRelated` resolve to `never`, so no fields are
 * removed. After `.related()` calls, only the declared relation keys are replaced.
 */
type MergeRelated<TItem, TRelated extends object> = [keyof TRelated] extends [never]
  ? TItem
  : TItem extends unknown
    ? Omit<TItem, keyof TRelated> & TRelated
    : never

/**
 * Type-level: extract the final assembled result type of a QueryBuilder, taking its
 * cardinality into account.
 *
 * - many → Array<MergeRelated<TItem, TRelated>>
 * - one  → MergeRelated<TItem, TRelated> | null
 */
export type QueryBuilderResult<B> =
  B extends CustomQuery<Schema, infer TResult>
    ? TResult
    : B extends QueryBuilder<
          Schema,
          string,
          infer TItem,
          infer TRelated,
          infer TCard,
          'find' | 'get' | 'paginate' | 'all'
        >
      ? TCard extends 'one'
        ? MergeRelated<TItem, TRelated> | null
        : Array<MergeRelated<TItem, TRelated>>
      : never

/**
 * Type-level: extract the `kind` discriminator (`'find' | 'get' | 'paginate' | 'all'`) of a
 * QueryBuilder. Used by hooks to widen their return shape for paginated queries.
 */
export type QueryBuilderKind<B> =
  B extends CustomQuery<Schema, unknown>
    ? 'custom'
    : // oxlint-disable-next-line @typescript-eslint/no-explicit-any -- infer only the builder kind
      B extends QueryBuilder<Schema, string, any, any, any, infer K>
      ? K
      : never

/**
 * Any builder over schema S — the loose constraint for overload-dispatch seams,
 * where the public overloads carry the real types. Centralizes the `any` spread
 * so call sites don't each need a lint suppression. @internal
 */
// oxlint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyQueryBuilder<S extends Schema = any> = QueryBuilder<S, any, any, any, any, any>

/** Every query accepted by ordinary query consumers. */
// oxlint-disable-next-line @typescript-eslint/no-explicit-any -- schema variance at the public dispatch seam
export type AnyQuery<S extends Schema = any> = AnyQueryBuilder<S> | CustomQuery<S, unknown>

/** A list-producing find builder accepted by viewport/window query consumers. */
/* oxlint-disable @typescript-eslint/no-explicit-any -- public overload seam preserves concrete builder types */
export type AnyWindowQueryBuilder<S extends Schema = any> = QueryBuilder<
  S,
  any,
  any,
  any,
  'many',
  'find'
>
/* oxlint-enable @typescript-eslint/no-explicit-any */

/** Extract one assembled row from a list-producing query builder. */
export type QueryBuilderItem<B> = QueryBuilderResult<B> extends Array<infer T> ? T : never
