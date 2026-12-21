export { query } from './core/queryDeclaration.js'
export type { QueryDeclaration, QueryDeclarations } from './core/queryDeclaration.js'
// core
export type { CustomQuery, CustomQueryMethods } from './core/customQuery.js'
export type { CustomQueryRef } from './core/customQueryRef.js'
export {
  defineMutationQueue,
  Figbird,
  defineQuery,
  QueryArgsError,
  isFetching,
  isIdle,
  isLoading,
  isPending,
  isQueryDefinition,
  isQueryRequest,
} from './core/figbird.js'

export type {
  AnyQueryInput,
  ContinuitySource,
  CreateMutationOptions,
  DefineQuery,
  EventType,
  FigbirdEvent,
  FigbirdEvents,
  InFlightMutation,
  MutationActivity,
  MutationCallOptions,
  MutationParamsOptions,
  MutationEventMethod,
  MutationMethod,
  MutationQueueConfig,
  MutationQueueDefinition,
  MutationQueueOperation,
  MutationQueueRetry,
  MutationQueueRetryDelay,
  MutationQueueSnapshot,
  MutationQueueStatus,
  MutationSchedule,
  MutationsHandle,
  MutationsProxy,
  PreparedQuery,
  QueryDefinition,
  QueryInput,
  QueryRequest,
  ReconnectJitter,
  RetryDelay,
  StandardSchemaV1,
  TransactionContext,
  TransactionMutationsHandle,
  TransactionMutationsProxy,
  VisibilitySource,
  WriteMutationOptions,
} from './core/figbird.js'
export {
  MutationQueueDiscardedError,
  MutationSupersededError,
  isMutationSupersededError,
} from './core/figbird.js'
export type { CacheQueryEffect, FetchReason, QueryGraphRef, TraceCause } from './core/events.js'
export type { MutationQueue } from './core/mutationQueue.js'
export { ItemRemovedError, isItemRemovedError } from './core/errors.js'
export { compareValues } from './core/sort.js'
export type { ValueComparator } from './core/sort.js'

// schema
export { createSchema, service } from './core/schema.js'
export type {
  AnySchema,
  DefaultServiceDeclaration,
  RelationshipDef,
  RelationshipHelpers,
  RelationshipHop,
  RelationshipsConfig,
  ResolvedServiceDef,
  Schema,
  SchemaRelationships,
  Service,
  ServiceByName,
  ServiceByPath,
  ServiceCreate,
  ServiceDeclaration,
  ServiceDefinitionByPath,
  ServiceItem,
  ServiceMethods,
  ServiceQueries,
  ServiceNames,
  ServicePaths,
  ServicePatch,
  ServiceQuery,
  ServiceTypeDefinition,
  ServiceUpdate,
} from './core/schema.js'

// query builder
export type {
  AnyQuery,
  AnyQueryBuilder,
  AnyWindowQueryBuilder,
  QueryAST,
  QueryBuilder,
  QueryBuilderItem,
  QueryBuilderKind,
  QueryBuilderProxy,
  QueryBuilderResult,
} from './core/queryBuilder.js'

export type {
  CustomOperator,
  CustomOperatorContext,
  ServiceOperators,
} from './core/queryOperators.js'

// query classification report types (returned by figbird.explain / figbird.inspect)
export type { ClassificationReason, QueryNodeClass } from './core/queryClassification.js'
export type {
  ExplainNode,
  ExplainReport,
  InspectedCacheEntity,
  InspectedCacheService,
  InspectedQuery,
  InspectedRelationalQuery,
} from './core/figbird.js'
export type { QueryFetchHistoryEntry } from './core/queryFetchRunner.js'

// relational query
export type {
  RelationalPaginationState,
  RelationalQueryRef,
  RelationalQueryState,
} from './core/figbird.js'
export type { ColdReadGroup, InspectedPagination } from './core/relationalQuery.js'
export type { RootMetadata } from './core/relationalQueryRoots.js'
export type { PageContinuation } from './adapters/queryPage.js'
export type { QueryRef } from './core/queryRef.js'

// adapters
export {
  cursorPagination,
  FeathersAdapter,
  feathersTransactions,
  FeathersTransactionError,
  offsetPagination,
} from './adapters/feathers.js'
export type {
  ConnectionEventsSubscriber,
  CursorPaginationOptions,
  CustomOperatorRegistration,
  FeathersAdapterOptions,
  FeathersCursorPagination,
  FeathersOffsetPagination,
  FeathersPagination,
  FeathersTransaction,
  FeathersTransactionResult,
  FeathersTransactionsOptions,
} from './adapters/feathers.js'
export { matcher } from './adapters/matcher.js'
export type { Query } from './adapters/matcher.js'
export type { MatchResult } from './core/queryTypes.js'

// Adapter interface and types
export type {
  Adapter,
  AdapterConnectionEvent,
  AdapterFindMeta,
  AdapterParams,
  AdapterQuery,
  AdapterTransactionOperation,
  EventHandlers,
  MatcherContext,
  PageCursor,
  PageInfo,
  PageRequest,
  PageResponse,
  PageSource,
  QueryResponse,
  RealtimeEventContext,
} from './adapters/adapter.js'

// react hooks
export { createHooks } from './react/createHooks.js'
export type { FigbirdHooks } from './react/createHooks.js'
export { FigbirdProvider, useFigbird } from './react/context.js'
// The write-side story: useMutations (from createHooks(schema), which types it) returns
// the provider instance's stateless write proxy; useAction carries per-action
// pending/error; useMutating answers entity/service-level "is anything in flight".
// Imperative code uses figbird.m directly.
export { useAction } from './react/useAction.js'
export { useMutating } from './react/useMutating.js'
export { useMutationQueue } from './react/useMutationQueue.js'
// Deprecated: superseded by useMutations + useAction + useMutating.
export { useMutation } from './react/useMutation.js'
// useFeathers is the raw-client escape hatch, typed via createHooks.
export { useFeathers } from './react/useFeathers.js'
// Legacy generation (deprecated): descriptor-based reads. Fully functional, but new
// code should use useQuery + builders.
export { useFind, useGet } from './react/useQueryByDesc.js'
// Data-first reads and the explicit result-object counterpart.
export { useQuery, useQueryResult } from './react/useQuery.js'
// useWindowQuery keeps a bounded set of relational pages around a visible index range.
export { useWindowQuery } from './react/useWindowQuery.js'
// Parallel data and result-object reads.
export { useQueries, useQueryResults } from './react/useQueries.js'
export { useDelayedFlag } from './react/useDelayedFlag.js'
// The rest of the no-flash kit (see the "no-flash checklist" docs section):
export { useDebouncedTransition } from './react/useDebouncedTransition.js'
export { DelayedFallback } from './react/DelayedFallback.js'
export type {
  PaginationControls,
  RelationalQueryResult,
  SuspenseQueryResult,
  UseQueryHook,
  UseQueryOptions,
  UseQueryResultHook,
  UseQueryResultOptions,
} from './react/useQuery.js'
export type {
  SuspenseWindowQueryResult,
  UseWindowQueryHook,
  UseWindowQueryOptions,
  WindowQueryResult,
  WindowRange,
} from './react/useWindowQuery.js'
export type { WindowQueryConfig, WindowQueryRef, WindowQueryState } from './core/windowQuery.js'
export type { UseQueriesHook, UseQueriesOptions, UseQueryResultsHook } from './react/useQueries.js'

// Query-related types for advanced usage
export type {
  FindQueryConfig,
  GetQueryConfig,
  QueryConfig,
  QueryState,
  QueryStatus,
} from './core/figbird.js'
export type {
  FindDescriptor,
  GetDescriptor,
  QueryDescriptor,
  QueryExecutionOptions,
  ServiceState,
} from './core/queryTypes.js'

// React hook result types
export type { UseActionHook, UseActionResult } from './react/useAction.js'
export type { UseMutatingFilter } from './react/useMutating.js'
export type { UseMutationQueueHook } from './react/useMutationQueue.js'
export type { UseMutationResult } from './react/useMutation.js'
export type { QueryResult } from './react/useQueryByDesc.js'

// Feathers-specific types for TypeScript users
export type {
  FeathersClient,
  FeathersClientLike,
  FeathersFindMeta,
  FeathersParams,
  FeathersService,
  FeathersServiceLike,
  TypedFeathersClient,
  TypedFeathersService,
} from './adapters/feathers.js'

// Adapter options for creating custom adapters
export type { PrepareQueryOptions } from './adapters/matcher.js'
