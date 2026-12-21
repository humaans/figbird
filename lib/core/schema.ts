/**
 * Schema types for Figbird
 * These types enable type-safe service definitions and query inference
 */

import {
  isQueryDeclaration,
  type QueryDeclarations,
  type DeclaredQueries,
} from './queryDeclaration.js'
import {
  LOCAL_QUERY_OPERATORS,
  PROJECTION_QUERY_FILTERS,
  SERVER_WINDOW_QUERY_FILTERS,
} from './queryClassification.js'
import type { ServiceOperators, ServicePolicy } from './queryOperators.js'
import { isQueryBuilderMember, type ReservedQueryName } from './queryBuilderMembers.js'

// Unique symbol for phantom types - keeps internal typing machinery hidden
declare const $phantom: unique symbol

// Base service type definition interface that users provide
export interface ServiceTypeDefinition {
  item: unknown
  create?: unknown
  update?: unknown
  patch?: unknown
  query?: unknown
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  methods?: Record<string, (...args: any[]) => any>
}

// oxlint-disable-next-line @typescript-eslint/no-explicit-any
type AnyMethodsType = Record<string, (...args: any[]) => any>

/**
 * The fully-resolved shape a service's phantom slot carries: every payload present,
 * defaults already applied. `service<T>()` resolves a user-facing
 * `ServiceTypeDefinition` (optional fields) into this.
 */
export interface ResolvedServiceDef {
  item: unknown
  query: unknown
  create: unknown
  update: unknown
  patch: unknown
  methods: AnyMethodsType
  queries: Record<string, (...args: never[]) => unknown>
}

// Internal service representation — the resolved definition lives in one phantom slot
export interface Service<
  TDef extends ResolvedServiceDef = ResolvedServiceDef,
  TName extends string = string,
  TPath extends string = string,
> {
  readonly queryMethods?: QueryDeclarations
  readonly queryOperators?: ServicePolicy
  readonly name: TName
  readonly path: TPath
  readonly [$phantom]?: TDef
}

// Helper types to derive payload types from service definition
type DeriveCreate<TServiceDef extends ServiceTypeDefinition> = 'create' extends keyof TServiceDef
  ? Exclude<TServiceDef['create'], undefined>
  : Partial<TServiceDef['item']>

type DeriveUpdate<TServiceDef extends ServiceTypeDefinition> = 'update' extends keyof TServiceDef
  ? Exclude<TServiceDef['update'], undefined>
  : TServiceDef['item']

type DerivePatch<TServiceDef extends ServiceTypeDefinition> = 'patch' extends keyof TServiceDef
  ? Exclude<TServiceDef['patch'], undefined>
  : Partial<TServiceDef['item']>

type DeriveMethods<TServiceDef extends ServiceTypeDefinition> =
  TServiceDef['methods'] extends undefined
    ? Record<never, never>
    : NonNullable<TServiceDef['methods']>

type DeriveQuery<TServiceDef extends ServiceTypeDefinition> = 'query' extends keyof TServiceDef
  ? Exclude<TServiceDef['query'], undefined>
  : Record<string, unknown>

/** Apply the payload defaults, turning a user definition into a resolved one. */
type ResolveDef<TServiceDef extends ServiceTypeDefinition> = {
  item: TServiceDef['item']
  query: DeriveQuery<TServiceDef>
  create: DeriveCreate<TServiceDef>
  update: DeriveUpdate<TServiceDef>
  patch: DerivePatch<TServiceDef>
  methods: DeriveMethods<TServiceDef>
  queries: Record<never, never>
}

type ExplicitServicePath<TPath extends string> = string extends TPath
  ? never
  : '' extends TPath
    ? never
    : TPath

/** A path-bound service definition waiting to be named by `createSchema`. */
export interface ServiceDeclaration<
  TDef extends ResolvedServiceDef = ResolvedServiceDef,
  TPath extends string = string,
> {
  readonly path: TPath
  readonly [$phantom]?: TDef
  readonly queryOperators: ServicePolicy | undefined
  /** Declare the meaning of custom find keys. A predicate runs locally, 'server' refetches. */
  operators(operators: ServiceOperators<TDef['item']>): ServiceDeclaration<TDef, TPath>
  /** Keep all finds and gets on this service server-authoritative. */
  server(): ServiceDeclaration<TDef, TPath>
  readonly queryMethods: QueryDeclarations
  /** Replace this service's complete set of custom read declarations. */
  queries<const Q extends QueryDeclarations>(
    definitions: Q & NoReservedQueryNames<Q>,
  ): ServiceDeclaration<WithQueries<TDef, Q>, TPath>
}

/**
 * Rejects a declaration named like a builder member; `createSchema` rejects it at runtime
 * too. Only the names written in the declaration are examined, not inherited ones.
 */
type NoReservedQueryNames<Q> = { readonly [K in Extract<keyof Q, ReservedQueryName>]: never }

type WithQueries<TDef extends ResolvedServiceDef, Q extends QueryDeclarations> = Omit<
  TDef,
  'queries'
> & { queries: DeclaredQueries<Q> }

/** A service definition whose transport path will default to its schema name. */
export interface DefaultServiceDeclaration<TDef extends ResolvedServiceDef> {
  readonly queryOperators: ServicePolicy | undefined
  /** Declare the meaning of custom find keys. A predicate runs locally, 'server' refetches. */
  operators(operators: ServiceOperators<TDef['item']>): DefaultServiceDeclaration<TDef>
  /** Keep all finds and gets on this service server-authoritative. */
  server(): DefaultServiceDeclaration<TDef>
  readonly queryMethods: QueryDeclarations
  /** Replace this service's complete set of custom read declarations. */
  queries<const Q extends QueryDeclarations>(
    definitions: Q & NoReservedQueryNames<Q>,
  ): DefaultServiceDeclaration<WithQueries<TDef, Q>>
  readonly [$phantom]?: TDef
  at<const TPath extends string>(path: ExplicitServicePath<TPath>): ServiceDeclaration<TDef, TPath>
}

type AnyServiceDeclaration =
  | Service
  | ServiceDeclaration<ResolvedServiceDef, string>
  | DefaultServiceDeclaration<ResolvedServiceDef>

type ServiceDefinitionCatalog<TDefinitions> = {
  [TPath in keyof TDefinitions]: ServiceTypeDefinition
}

interface ServiceFactory {
  <TServiceDef extends ServiceTypeDefinition>(): DefaultServiceDeclaration<ResolveDef<TServiceDef>>

  /**
   * Create a path-bound service declaration factory from a path-keyed service catalog.
   * The selected path determines both the runtime transport path and its service type.
   */
  from<TDefinitions extends ServiceDefinitionCatalog<TDefinitions>>(): <
    const TPath extends keyof TDefinitions & string,
  >(
    path: ExplicitServicePath<TPath>,
  ) => ServiceDeclaration<ResolveDef<TDefinitions[TPath]>, TPath>
}

function addOperators<TItem>(
  current: ServicePolicy | undefined,
  entries: ServiceOperators<TItem>,
): ServicePolicy {
  if (current === 'server') return current
  // Erase the item type only after binding the predicates to their service.
  return { ...current, ...entries } as ServiceOperators
}

function defaultDeclaration<TDef extends ResolvedServiceDef>(
  queryMethods: QueryDeclarations = {},
  queryOperators?: ServicePolicy,
): DefaultServiceDeclaration<TDef> {
  return {
    queryMethods,
    queryOperators,
    at: path => pathDeclaration(path, queryMethods, queryOperators),
    queries: definitions => defaultDeclaration(definitions, queryOperators),
    operators: entries => defaultDeclaration(queryMethods, addOperators(queryOperators, entries)),
    server: () => defaultDeclaration(queryMethods, 'server'),
  }
}

function pathDeclaration<TDef extends ResolvedServiceDef, TPath extends string>(
  path: TPath,
  queryMethods: QueryDeclarations = {},
  queryOperators?: ServicePolicy,
): ServiceDeclaration<TDef, TPath> {
  return {
    path,
    queryMethods,
    queryOperators,
    queries: definitions => pathDeclaration(path, definitions, queryOperators),
    operators: entries =>
      pathDeclaration(path, queryMethods, addOperators(queryOperators, entries)),
    server: () => pathDeclaration(path, queryMethods, 'server'),
  }
}

function declareService<TServiceDef extends ServiceTypeDefinition>(): DefaultServiceDeclaration<
  ResolveDef<TServiceDef>
> {
  return defaultDeclaration()
}

function serviceFromCatalog<TDefinitions extends ServiceDefinitionCatalog<TDefinitions>>() {
  return <const TPath extends keyof TDefinitions & string>(
    path: ExplicitServicePath<TPath>,
  ): ServiceDeclaration<ResolveDef<TDefinitions[TPath]>, TPath> => pathDeclaration(path)
}

export const service: ServiceFactory = Object.assign(declareService, {
  from: serviceFromCatalog,
})

// Base schema interface - flexible to preserve specific service types
export interface Schema {
  services: Record<string, Service>
  relationships?: SchemaRelationships
}

/**
 * Type-level lookup: the relationship map declared for service N, or `never` when
 * the schema has none. The single spelling of the `relationships` conditional
 * tower — `ResolveRelatedItem`, `ResolveRelatedService`, and the builder's
 * `RelationNames` all build on it.
 */
export type ServiceRelationships<S extends Schema, N extends string> =
  S['relationships'] extends Record<string, Record<string, unknown>>
    ? N extends keyof S['relationships']
      ? NonNullable<S['relationships']>[N]
      : never
    : never

/** The relationship definition for relation R on service N, or `never`. */
export type RelationshipOf<
  S extends Schema,
  N extends string,
  R extends string,
> = R extends keyof ServiceRelationships<S, N> ? ServiceRelationships<S, N>[R] : never

/**
 * Type-level lookup: given schema S, service N, relation name R, and (optionally) a
 * set of nested relations already merged into the related item, resolve the final
 * assembled type wrapped in the relationship's cardinality.
 *
 * - `one`      → (RelItem & TNested) | null   (no match returns null at runtime)
 * - `many`     → Array<RelItem & TNested>
 * - `embedded` → Array<RelItem & TNested>     (ids embedded on the parent)
 *
 * TNested flows through from refine callbacks in `.related(name, c => c.related(...))`
 * so deeply-nested relations are reflected in the outer shape.
 */
type MergeNestedRelation<TItem, TNested extends object> = [keyof TNested] extends [never]
  ? TItem
  : TItem extends unknown
    ? Omit<TItem, keyof TNested> & TNested
    : never

export type ResolveRelatedItem<
  S extends Schema,
  N extends string,
  R extends string,
  TNested extends object = {},
> =
  RelationshipOf<S, N, R> extends RelationshipDef<infer TDest, infer TCard>
    ? TDest extends ServiceNames<S>
      ? TCard extends 'one'
        ? MergeNestedRelation<ServiceItem<S, TDest>, TNested> | null
        : Array<MergeNestedRelation<ServiceItem<S, TDest>, TNested>>
      : never
    : never

/**
 * Type-level lookup: extract the destination service name (as a literal) for a given
 * relation. Used by the query builder so refine callbacks get a correctly-typed inner
 * builder (e.g. `c => c.related(...)` — `c` is a builder over the destination service).
 */
export type ResolveRelatedService<S extends Schema, N extends string, R extends string> =
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  RelationshipOf<S, N, R> extends RelationshipDef<infer TDest, any>
    ? TDest & ServiceNames<S>
    : never

/**
 * Relationship definition for connecting services.
 *
 * The destService and cardinality are generic so that `one({ destService: 'users', ... })`,
 * `many(...)`, and `embed(...)` preserve those as literal types in the schema. This is
 * what lets the query builder infer the related item type from the schema at the call site.
 *
 * Cardinality variants:
 * - `'one'`      — single related item, single-hop (`parent.sourceField → dest.destField`)
 *                  or chained through an intermediate service via `via`
 * - `'many'`     — array of related items, single-hop or two-hop (junction-table) via `via`
 * - `'embedded'` — array of related items where `parent.sourceField` is itself a list of
 *                  dest ids (a server-materialised preview field; bounded payload)
 */
export interface RelationshipDef<
  TDest extends string = string,
  TCardinality extends 'one' | 'many' | 'embedded' = 'one' | 'many' | 'embedded',
> {
  /**
   * Field on the side closer to the parent within the *current* hop.
   * - For single-hop relations: a field on the parent.
   * - For two-hop `many` (when `via` is set): a field on the junction (the FK pointing
   *   to the destination service).
   * - For `'embedded'`: a list-of-ids field on the parent.
   */
  sourceField: string
  destService: TDest
  destField: string
  cardinality: TCardinality
  query?: Record<string, unknown> // optional additional filter
  /**
   * First hop for two-hop relations — junction-table `many`, or a chained `one`
   * (parent → intermediate → destination). When present, `sourceField` /
   * `destService` / `destField` describe the second hop (intermediate → dest) and
   * `via` describes the first (parent → intermediate). Capped at two hops total.
   */
  via?: {
    sourceField: string
    destService: string
    destField: string
    query?: Record<string, unknown>
  }
}

/**
 * Map of relationships per service — the loose shape used by Figbird-agnostic code paths.
 * A concrete schema produced by createSchema narrows this further.
 */
export type SchemaRelationships = Record<string, Record<string, RelationshipDef>>

/**
 * Field reference on an item: a known field name. Untyped items (schema-less usage,
 * the bare helper exports) fall back to plain strings.
 */
type FieldsOf<TItem> = unknown extends TItem ? string : keyof TItem & string

/**
 * Hop config — one segment of a relationship's traversal. For single-hop relations there's
 * just one of these; for two-hop `many` (junction tables) there are two.
 *
 * `destField` defaults to `'id'`. When the source and destination item types are known
 * (inside createSchema's per-service relationship factories), both field ends type-check
 * against the actual items.
 */
export interface RelationshipHop<
  TDest extends string = string,
  TSourceItem = unknown,
  TDestItem = unknown,
> {
  sourceField: FieldsOf<TSourceItem>
  destService: TDest
  destField?: FieldsOf<TDestItem>
  query?: Record<string, unknown>
}

/** Normalize a hop's shorthand (defaulted destField) to the internal shape. */
function normalizeHop<TDest extends string>(
  hop: RelationshipHop<TDest>,
): RelationshipHop<TDest> & {
  sourceField: string
  destField: string
} {
  return {
    ...hop,
    sourceField: hop.sourceField,
    destField: hop.destField ?? 'id',
  }
}

/**
 * Runtime implementation behind the scoped `one` factory helper. Only reachable
 * through a per-service relationships factory, which is what types every hop end.
 *
 * Two-hop form: `one(parentToIntermediate, intermediateToDest)` chains two lookups
 * into a single declared edge (person → current employment → job role). When
 * multiple intermediate rows match a parent, the first resolves — make the first
 * hop selective (an FK on the parent, or a hop `query` filter) so at most one does.
 */
function one<TDest extends string>(def: RelationshipHop<TDest>): RelationshipDef<TDest, 'one'>
function one<TJunction extends string, TDest extends string>(
  parentToJunction: RelationshipHop<TJunction>,
  junctionToDest: RelationshipHop<TDest>,
): RelationshipDef<TDest, 'one'>
function one(
  first: RelationshipHop<string>,
  second?: RelationshipHop<string>,
): RelationshipDef<string, 'one'> {
  if (!second) {
    return { ...normalizeHop(first), cardinality: 'one' }
  }
  return twoHop(first, second, 'one')
}

/**
 * Build a two-hop relationship: `via` holds the parent → intermediate hop, the top
 * level holds intermediate → destination. Shared by `one(hop1, hop2)` (chained
 * lookups, e.g. person → current employment → job role) and `many(hop1, hop2)`
 * (junction tables).
 */
function twoHop<TCardinality extends 'one' | 'many'>(
  first: RelationshipHop<string>,
  second: RelationshipHop<string>,
  cardinality: TCardinality,
): RelationshipDef<string, TCardinality> {
  const junctionHop = normalizeHop(first)
  const destHop = normalizeHop(second)
  return {
    sourceField: destHop.sourceField,
    destService: destHop.destService,
    destField: destHop.destField,
    cardinality,
    ...(destHop.query ? { query: destHop.query } : {}),
    via: {
      sourceField: junctionHop.sourceField,
      destService: junctionHop.destService,
      destField: junctionHop.destField,
      ...(junctionHop.query ? { query: junctionHop.query } : {}),
    },
  }
}

/**
 * Helper to define a one-to-many or many-to-many relationship.
 *
 * Single-hop: `many({ sourceField, destService, destField, query? })`.
 *
 * Two-hop (junction table): `many(parentToJunction, junctionToDest)` — the consumer of
 * `.related(name)` sees the destination items directly; the junction is hidden.
 * Capped at two hops, matching Zero. For deeper traversals, model an intermediate
 * relation explicitly or reach for `embed` if a server-materialised slice is enough.
 *
 * See `one` for how these are reached.
 */
function many<TDest extends string>(def: RelationshipHop<TDest>): RelationshipDef<TDest, 'many'>
function many<TJunction extends string, TDest extends string>(
  parentToJunction: RelationshipHop<TJunction>,
  junctionToDest: RelationshipHop<TDest>,
): RelationshipDef<TDest, 'many'>
function many(
  first: RelationshipHop<string>,
  second?: RelationshipHop<string>,
): RelationshipDef<string, 'many'> {
  if (!second) {
    return { ...normalizeHop(first), cardinality: 'many' }
  }
  return twoHop(first, second, 'many')
}

/**
 * Helper to define an "embedded" relationship — the parent record carries a list of
 * destination ids in `sourceField` (a server-materialised preview / denormalised edge
 * list). The runtime fans those ids into a single `IN (...)` query against `destField`
 * on the destination service, then assembles per-parent slices in JS.
 *
 * Use this for bounded previews ("top 5 members of each role") where the junction is
 * hidden and the slice is computed server-side. **It's only as fresh as the parent
 * record:** a child being created/updated does not invalidate `embed` results unless
 * the parent's id-list field is recomputed. For unbounded relations, use `many` (with
 * a second hop if there's a junction table).
 */
function embed<TDest extends string>(
  def: RelationshipHop<TDest>,
): RelationshipDef<TDest, 'embedded'> {
  return { ...normalizeHop(def), cardinality: 'embedded' }
}

/** Extract the resolved definition carried by a Service value's phantom slot. */
type ServiceDefinitionOf<TService> =
  TService extends Service<infer TDef, string, string>
    ? TDef
    : TService extends ServiceDeclaration<infer TDef, string>
      ? TDef
      : TService extends DefaultServiceDeclaration<infer TDef>
        ? TDef
        : never

/** Extract the item type carried by a Service value's phantom slot. */
type ServiceItemOf<TService> = ServiceDefinitionOf<TService>['item']

/**
 * Relationship helpers passed to a per-service relationships factory. Scoped to both
 * the service map and the source service, so every end of every hop type-checks:
 * `destService` is constrained to the schema's service names, `sourceField` to the
 * source item's fields, and `destField` to the destination item's fields — including
 * both hops of a junction `many`, where the second hop's source is the junction item.
 */
export interface RelationshipHelpers<TServices = Record<string, Service>, TSourceItem = unknown> {
  one: {
    <TDest extends keyof TServices & string>(
      def: RelationshipHop<TDest, TSourceItem, ServiceItemOf<TServices[TDest]>>,
    ): RelationshipDef<TDest, 'one'>
    <TJunction extends keyof TServices & string, TDest extends keyof TServices & string>(
      parentToJunction: RelationshipHop<
        TJunction,
        TSourceItem,
        ServiceItemOf<TServices[TJunction]>
      >,
      junctionToDest: RelationshipHop<
        TDest,
        ServiceItemOf<TServices[TJunction]>,
        ServiceItemOf<TServices[TDest]>
      >,
    ): RelationshipDef<TDest, 'one'>
  }
  many: {
    <TDest extends keyof TServices & string>(
      def: RelationshipHop<TDest, TSourceItem, ServiceItemOf<TServices[TDest]>>,
    ): RelationshipDef<TDest, 'many'>
    <TJunction extends keyof TServices & string, TDest extends keyof TServices & string>(
      parentToJunction: RelationshipHop<
        TJunction,
        TSourceItem,
        ServiceItemOf<TServices[TJunction]>
      >,
      junctionToDest: RelationshipHop<
        TDest,
        ServiceItemOf<TServices[TJunction]>,
        ServiceItemOf<TServices[TDest]>
      >,
    ): RelationshipDef<TDest, 'many'>
  }
  embed: <TDest extends keyof TServices & string>(
    def: RelationshipHop<TDest, TSourceItem, ServiceItemOf<TServices[TDest]>>,
  ) => RelationshipDef<TDest, 'embedded'>
}

/**
 * The relationships config: one factory per source service, each receiving helpers
 * scoped to that service. Keeping factories per service (rather than one global
 * callback) is what lets `sourceField` type-check — a global callback can't know
 * which service a `one()` call is declared under.
 */
export type RelationshipsConfig<TServiceMap> = {
  [K in keyof TServiceMap]?: (
    helpers: RelationshipHelpers<TServiceMap, ServiceItemOf<TServiceMap[K]>>,
  ) => Record<string, RelationshipDef>
}

// Materialize a declaration with its literal schema name and transport path.
type MaterializeService<TDeclaration, TName extends string> =
  TDeclaration extends Service<infer TDef, string, infer TPath>
    ? Service<TDef, TName, TPath> & { readonly queryMethods: QueryDeclarations }
    : TDeclaration extends ServiceDeclaration<infer TDef, infer TPath>
      ? Service<TDef, TName, TPath> & { readonly queryMethods: QueryDeclarations }
      : TDeclaration extends DefaultServiceDeclaration<infer TDef>
        ? Service<TDef, TName, TName> & { readonly queryMethods: QueryDeclarations }
        : never

// Phase 2: Create a schema with services object map (preserves literal keys + typed
// relationships so downstream hooks can infer related item types at call sites).
/** The relationships map a set of per-service factories resolves to. */
type ResolvedRelationships<TServiceMap, TRelFactories> = {
  [K in keyof TRelFactories & keyof TServiceMap]: TRelFactories[K] extends (
    // oxlint-disable-next-line @typescript-eslint/no-explicit-any
    ...args: any[]
  ) => infer R
    ? R
    : never
}

export function createSchema<
  const TServiceMap extends Record<string, AnyServiceDeclaration>,
  const TRelFactories extends RelationshipsConfig<TServiceMap> = {},
>(config: {
  services: TServiceMap
  // The intersection is the standard contextual-typing trick: TRelFactories infers
  // the precise per-service return types from the value, while the
  // RelationshipsConfig member supplies the scoped helper parameter types to each
  // callback (inference alone would leave the params implicitly `any`).
  relationships?: TRelFactories & RelationshipsConfig<TServiceMap>
}): {
  services: {
    readonly [K in keyof TServiceMap]: MaterializeService<TServiceMap[K], K & string>
  }
  relationships: ResolvedRelationships<TServiceMap, TRelFactories>
} {
  const paths = new Map<string, string>()
  const serviceMap = Object.fromEntries(
    Object.entries(config.services).map(([name, declaration]) => {
      const path = 'path' in declaration ? declaration.path : name
      if (path === '') {
        throw new Error(`Service "${name}" has an empty transport path`)
      }

      const existingName = paths.get(path)
      if (existingName !== undefined) {
        throw new Error(
          `Services "${existingName}" and "${name}" use the same transport path "${path}"`,
        )
      }
      paths.set(path, name)

      const operators = declaration.queryOperators
      if (operators && operators !== 'server') {
        for (const [key, value] of Object.entries(operators)) {
          if (
            LOCAL_QUERY_OPERATORS.has(key) ||
            PROJECTION_QUERY_FILTERS.has(key) ||
            SERVER_WINDOW_QUERY_FILTERS.has(key)
          )
            throw new TypeError(`Cannot override built-in query operator "${key}" on "${name}"`)
          if (value !== 'server' && typeof value !== 'function')
            throw new TypeError(`Operator "${name}.${key}" must be a function or 'server'`)
        }
      }
      const queryMethods = declaration.queryMethods ?? {}
      for (const [method, marker] of Object.entries(queryMethods)) {
        if (isQueryBuilderMember(method))
          throw new TypeError(
            `Query "${name}.${method}" conflicts with a reserved query builder member`,
          )
        if (!isQueryDeclaration(marker))
          throw new TypeError(`Query "${name}.${method}" must be declared with query<F>()`)
      }
      return [
        name,
        Object.defineProperties(
          { name, path },
          {
            queryMethods: { value: Object.freeze({ ...queryMethods }) },
            queryOperators: {
              value:
                operators && operators !== 'server' ? Object.freeze({ ...operators }) : operators,
            },
          },
        ),
      ]
    }),
  ) as {
    readonly [K in keyof TServiceMap]: MaterializeService<TServiceMap[K], K & string>
  }

  // Invoke each per-service factory with the (runtime-identical) helpers
  const relationships: SchemaRelationships = {}
  for (const [name, factory] of Object.entries(config.relationships ?? {})) {
    if (factory) {
      relationships[name] = (factory as (h: unknown) => SchemaRelationships[string])({
        one,
        many,
        embed,
      })
    }
  }

  return {
    services: serviceMap,
    relationships: relationships as ResolvedRelationships<TServiceMap, TRelFactories>,
  }
}

// Type helpers to extract types from schema
export type ServiceNames<S extends Schema> = keyof S['services'] & string

export type ServiceByName<S extends Schema, N extends ServiceNames<S>> = S['services'][N]

type ServicePath<TService> =
  TService extends Service<ResolvedServiceDef, string, infer TPath> ? TPath : never

export type ServicePaths<S extends Schema> = {
  [N in ServiceNames<S>]: ServicePath<ServiceByName<S, N>>
}[ServiceNames<S>]

type ServicesByPath<S extends Schema> = {
  [N in ServiceNames<S> as ServicePath<ServiceByName<S, N>>]: ServiceByName<S, N>
}

export type ServiceByPath<S extends Schema, P extends ServicePaths<S>> = ServicesByPath<S>[P]

/** The resolved service definition selected specifically through its transport path. */
export type ServiceDefinitionByPath<
  S extends Schema,
  P extends ServicePaths<S>,
> = ServiceDefinitionOf<ServiceByPath<S, P>>

export type ServiceItem<S extends Schema, N extends ServiceNames<S>> = ServiceDefinitionOf<
  ServiceByName<S, N>
>['item']

export type ServiceCreate<S extends Schema, N extends ServiceNames<S>> = ServiceDefinitionOf<
  ServiceByName<S, N>
>['create']

export type ServiceUpdate<S extends Schema, N extends ServiceNames<S>> = ServiceDefinitionOf<
  ServiceByName<S, N>
>['update']

export type ServicePatch<S extends Schema, N extends ServiceNames<S>> = ServiceDefinitionOf<
  ServiceByName<S, N>
>['patch']

export type ServiceQuery<S extends Schema, N extends ServiceNames<S>> = ServiceDefinitionOf<
  ServiceByName<S, N>
>['query']

export type ServiceMethods<S extends Schema, N extends ServiceNames<S>> = ServiceDefinitionOf<
  ServiceByName<S, N>
>['methods']

export type ServiceQueries<S extends Schema, N extends ServiceNames<S>> = ServiceDefinitionOf<
  ServiceByName<S, N>
>['queries']

// Helper to find service by name string (for runtime lookup)
export function findServiceByName<S extends Schema>(
  schema: S | undefined,
  name: string,
): Service | undefined {
  if (!schema) return undefined
  return schema.services[name]
}

export function resolveServicePath<S extends Schema>(schema: S | undefined, name: string): string {
  return findServiceByName(schema, name)?.path ?? name
}

/** A field whose value is the id of another service's record, keyed by transport paths. */
export interface ForeignKey {
  sourceField: string
  destService: string
}

/**
 * Each service path's direct `one` relations to a destination's id, the references a
 * write can make. A `one` to another field (a person's profile found by
 * `profiles.personId`) is a reference the other way. `isIdField` is the adapter's
 * statement of which field holds a service's id.
 */
export function foreignKeys(
  schema: Schema | undefined,
  isIdField: (serviceName: string, field: string) => boolean,
): Map<string, ForeignKey[]> {
  const keys = new Map<string, ForeignKey[]>()
  for (const [name, relations] of Object.entries(schema?.relationships ?? {})) {
    const direct = Object.values(relations)
      .filter(
        relation =>
          relation.cardinality === 'one' &&
          relation.via === undefined &&
          isIdField(resolveServicePath(schema, relation.destService), relation.destField),
      )
      .map(({ sourceField, destService }) => ({
        sourceField,
        destService: resolveServicePath(schema, destService),
      }))
    if (direct.length > 0) keys.set(resolveServicePath(schema, name), direct)
  }
  return keys
}

// Type guard to check if schema is defined
export function hasSchema<S extends Schema>(schema: S | undefined): schema is S {
  return schema !== undefined
}

// Default schema type when no schema is provided
// Use a branded subtype of Schema so we can detect "untyped schema" in conditional types
declare const $anySchemaBrand: unique symbol
export interface AnySchema extends Schema {
  readonly [$anySchemaBrand]: 'AnySchema'
}
