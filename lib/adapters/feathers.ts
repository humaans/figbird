import type {
  Adapter,
  AdapterConnectionEvent,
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
} from './adapter.js'
import { matcher, type PrepareQueryOptions, type Query } from './matcher.js'
import type { Schema, ServiceDefinitionByPath, ServicePaths } from '../core/schema.js'

import { sameValue } from '../core/valueEquality.js'
import { FeathersRevisions, includePage, withRevision } from './revisions.js'

// Helper types for field extraction
type IdExtractor = (item: unknown) => string | number | undefined
type IdFieldType = string | IdExtractor

type UpdatedAtExtractor = (item: unknown) => string | Date | number | null | undefined
type UpdatedAtFieldType = string | UpdatedAtExtractor

type Timestamp = string | number | Date | null | undefined

// Feathers-specific types for the Feathers adapter

/**
 * Example usage with domain query types:
 * ```typescript
 * // In your schema, define your query fields including any Feathers controls you need
 * interface TodoQuery {
 *   completed?: boolean
 *   category?: string
 *   priority?: 'low' | 'medium' | 'high'
 *   $limit?: number
 *   $skip?: number
 *   $sort?: Record<string, 1 | -1>
 * }
 *
 * // The adapter is generic over your query type
 * const adapter = new FeathersAdapter<TodoQuery>(feathers)
 *
 * // Users get full type safety
 * const params: FeathersParams<TodoQuery> = {
 *   query: {
 *     completed: true,      // Domain field
 *     priority: 'high',     // Domain field
 *     $limit: 10,          // Control field (if included in your type)
 *     $skip: 20,           // Control field (if included in your type)
 *     $sort: { createdAt: -1 } // Control field (if included in your type)
 *   }
 * }
 * ```
 */

/**
 * Feathers service method parameters
 * Generic over TQuery for type-safe query handling
 */
export interface FeathersParams<TQuery = Record<string, unknown>> {
  /**
   * Query fields for filtering, sorting, pagination, etc.
   * When used with Figbird schemas, the query type is inferred per service.
   */
  query?: TQuery
  /** Optional connection information passed through to the Feathers client. */
  connection?: unknown
  /** Optional headers to include with the request. */
  headers?: Record<string, string>
  /** Any additional adapter-specific params are allowed. */
  [key: string]: unknown
}

/**
 * Feathers-specific metadata for find operations
 */
export interface FeathersFindMeta {
  /** Total number of items matching the query (may be -1 if unknown). */
  total: number
  /** Page size used for the current result set. */
  limit: number
  /** Number of items skipped (offset) for this page. */
  skip: number
  /** Additional adapter-specific metadata. */
  [key: string]: unknown
}

type FeathersFindResult =
  | {
      data: unknown[]
      total?: number
      limit?: number
      skip?: number
    }
  | unknown[]

/** Request/response mapping for a cursor-paginated Feathers service. */
export interface FeathersCursorPagination {
  kind: 'cursor'
  query(page: PageRequest): Record<string, unknown>
  pageInfo(response: unknown): PageInfo
  /** Largest page the cursor service accepts. */
  maxPageSize?: number
  /** See `PageSource.cursorStability`. */
  cursorStability?: 'ordering'
}

/** Select the built-in `$limit`/`$skip` behavior for a Feathers service. */
export interface FeathersOffsetPagination {
  kind: 'offset'
}

export type FeathersPagination = FeathersCursorPagination | FeathersOffsetPagination

export interface CursorPaginationOptions {
  /**
   * Largest page the cursor service accepts. `.all()` caps its batch size at
   * this value, and larger explicit `.paginate()` page sizes fail locally.
   */
  maxPageSize?: number
  /**
   * Opt into local updates when explicit filter and sort inputs are unchanged.
   * Use `ordering` only when cursors depend on result-set position rather than
   * arbitrary row values or a mutable server snapshot.
   */
  cursorStability?: 'ordering'
  /**
   * Map Figbird's adapter-neutral request to Feathers query controls. Defaults
   * to `$limit`/`$after` and optional `$total`.
   */
  query?: (page: PageRequest) => Record<string, unknown>
  /**
   * Read continuation information from the raw service response. Defaults to
   * top-level `{ hasNextPage, endCursor, total? }` fields.
   */
  pageInfo?: (response: unknown) => PageInfo
}

function isPageCursor(value: unknown): value is PageCursor {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
}

/**
 * Configure one Feathers service to use opaque cursor pagination.
 *
 * @example
 * new FeathersAdapter(client, {
 *   pagination: { 'api/documents': cursorPagination() },
 * })
 */
export function cursorPagination({
  maxPageSize,
  cursorStability,
  query = page => ({
    $limit: page.limit,
    $after: page.after ?? null,
    ...(page.includeTotal ? { $total: true } : {}),
  }),
  pageInfo = response => {
    const value = response as Record<string, unknown> | null
    if (!value || typeof value.hasNextPage !== 'boolean') {
      throw new Error('Cursor-paginated Feathers response must include hasNextPage')
    }
    const total = typeof value.total === 'number' ? { total: value.total } : {}
    if (!value.hasNextPage) return { hasMore: false, ...total }
    if (!isPageCursor(value.endCursor)) {
      throw new Error('Cursor-paginated Feathers response has more pages but no endCursor')
    }
    return { hasMore: true, endCursor: value.endCursor, ...total }
  },
}: CursorPaginationOptions = {}): FeathersCursorPagination {
  if (maxPageSize !== undefined && (!Number.isInteger(maxPageSize) || maxPageSize <= 0)) {
    throw new Error(
      `cursorPagination(): maxPageSize must be a positive integer, got ${maxPageSize}`,
    )
  }
  return {
    kind: 'cursor',
    query,
    pageInfo,
    ...(maxPageSize !== undefined ? { maxPageSize } : {}),
    ...(cursorStability !== undefined ? { cursorStability } : {}),
  }
}

const OFFSET_PAGINATION: FeathersOffsetPagination = { kind: 'offset' }

type GetAnswer = QueryResponse<unknown, undefined>
interface PendingGet {
  promise: Promise<GetAnswer>
  resolve(row: GetAnswer | Promise<GetAnswer>): void
}

/** A get with no query and no other params: the only kind a find by ids can stand in for. */
function isPlainGet(params: FeathersParams<unknown> | undefined): boolean {
  if (params === undefined) return true
  return Object.entries(params).every(([key, value]) =>
    key === 'query'
      ? value == null || Object.keys(value as object).length === 0
      : value === undefined,
  )
}

/** Upper bound on ids per `findByIds` request, keeping REST URLs under length limits. */
const FIND_BY_IDS_CHUNK_SIZE = 100

const defaultIdField: IdExtractor = item => {
  if (item == null || typeof item !== 'object') return undefined
  const obj = item as Record<string, unknown>
  return (obj.id ?? obj._id) as string | number | undefined
}

/** Explicitly keep one Feathers service on the built-in `$limit`/`$skip` path. */
export function offsetPagination(): FeathersOffsetPagination {
  return OFFSET_PAGINATION
}

/**
 * Strict Feathers service interface returned by standalone `useFeathers()` and
 * passed to `FeathersTransaction` helpers.
 */
export interface FeathersService {
  get(id: string | number, params?: FeathersParams): Promise<unknown>
  find(params?: FeathersParams): Promise<FeathersFindResult>
  create(data: unknown, params?: FeathersParams): Promise<unknown>
  create(data: unknown[], params?: FeathersParams): Promise<unknown[]>
  update(id: string | number, data: unknown, params?: FeathersParams): Promise<unknown>
  patch(id: string | number, data: unknown, params?: FeathersParams): Promise<unknown>
  remove(id: string | number, params?: FeathersParams): Promise<unknown>
  on(event: string, listener: (data: unknown) => void): void
  off(event: string, listener: (data: unknown) => void): void
  [method: string]: unknown
}

/**
 * Strict Feathers client interface returned by standalone `useFeathers()` and
 * exposed on `FeathersAdapter.feathers`.
 */
export interface FeathersClient {
  service(name: string): FeathersService
  io?: unknown
  socket?: unknown
  primus?: unknown
  [key: string]: unknown
}

/**
 * Structural Feathers service input accepted by `FeathersAdapter`.
 * Parameters are broad and CRUD methods are optional so typed `@feathersjs/feathers`
 * v4/v5 services (including partial-CRUD services that omit `update`, auth services,
 * and mock clients) are directly assignable without a proxy wrapper or cast.
 */
/* oxlint-disable @typescript-eslint/no-explicit-any -- structural input boundary for typed Feathers services */
export interface FeathersServiceLike {
  get?(id: any, params?: any): Promise<unknown>
  find?(params?: any): Promise<unknown>
  create?(data: any, params?: any): Promise<unknown>
  update?(id: any, data: any, params?: any): Promise<unknown>
  patch?(id: any, data: any, params?: any): Promise<unknown>
  remove?(id: any, params?: any): Promise<unknown>
  on(event: any, listener: (data: any) => void): unknown
  off(event: any, listener: (data: any) => void): unknown
}
/* oxlint-enable @typescript-eslint/no-explicit-any */

/**
 * Structural Feathers client input accepted by `FeathersAdapter`.
 * Compatible with `@feathersjs/feathers` `Application`, `FeathersClient`, and mock clients.
 */
export interface FeathersClientLike {
  /* oxlint-disable-next-line @typescript-eslint/no-explicit-any -- structural input boundary for typed Feathers applications */
  service(name: any): FeathersServiceLike
  io?: unknown
  socket?: unknown
  primus?: unknown
}

interface ReconnectEventSource {
  on(event: string, listener: () => void): void
  off?: (event: string, listener: () => void) => void
  removeListener?: (event: string, listener: () => void) => void
}

type ConnectionEventListener = (...args: unknown[]) => void

interface ConnectionEventSource {
  on(event: string, listener: ConnectionEventListener): void
  off?: (event: string, listener: ConnectionEventListener) => void
  removeListener?: (event: string, listener: ConnectionEventListener) => void
}

interface SocketIoConnectionSource extends ConnectionEventSource {
  active?: boolean
  connected?: boolean
  id?: string
  io?: ConnectionEventSource & {
    engine?: { transport?: { name?: string } }
  }
}

/**
 * Typed Feathers service for a specific service in the schema.
 * Provides full type safety for CRUD methods and custom methods.
 */
export type TypedFeathersService<
  TItem,
  TCreate,
  TUpdate,
  TPatch,
  TQuery,
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  TMethods extends Record<string, (...args: any[]) => any>,
> = {
  get(id: string | number, params?: FeathersParams<TQuery>): Promise<TItem>
  find(
    params?: FeathersParams<TQuery>,
  ): Promise<{ data: TItem[]; total?: number; limit?: number; skip?: number } | TItem[]>
  create(data: TCreate, params?: FeathersParams<TQuery>): Promise<TItem>
  create(data: TCreate[], params?: FeathersParams<TQuery>): Promise<TItem[]>
  update(id: string | number, data: TUpdate, params?: FeathersParams<TQuery>): Promise<TItem>
  patch(id: null, data: TPatch | TPatch[], params?: FeathersParams<TQuery>): Promise<TItem[]>
  patch(id: string | number, data: TPatch, params?: FeathersParams<TQuery>): Promise<TItem>
  remove(id: null, params?: FeathersParams<TQuery>): Promise<TItem[]>
  remove(id: string | number, params?: FeathersParams<TQuery>): Promise<TItem>
  on(event: string, listener: (data: TItem) => void): void
  off(event: string, listener: (data: TItem) => void): void
} & TMethods

/**
 * Typed Feathers client based on schema.
 * Uses a mapped type that creates a union of call signatures, enabling literal
 * narrowing: when you call service('api/notes'), only that path's signature matches.
 *
 * @example
 * const client: TypedFeathersClient<typeof schema> = ...
 * const note = await client.service('api/notes').get('1')  // note: Note
 * await client.service('api/notes').archive(['1'])         // Custom method typed!
 */
export type TypedFeathersClient<S extends Schema> = {
  service<P extends ServicePaths<S>>(
    servicePath: P,
  ): TypedFeathersService<
    ServiceDefinitionByPath<S, P>['item'],
    ServiceDefinitionByPath<S, P>['create'],
    ServiceDefinitionByPath<S, P>['update'],
    ServiceDefinitionByPath<S, P>['patch'],
    ServiceDefinitionByPath<S, P>['query'],
    ServiceDefinitionByPath<S, P>['methods']
  >
}

/**
 * A custom query operator implementation: receives the operand from the query
 * (`{ $asOf: '2026-07-06' }` → `'2026-07-06'`) and the resolved service path,
 * then returns an item predicate. Registered operators are matched at the top level
 * of the query.
 */
export interface CustomOperatorContext {
  serviceName: string
}

export type CustomOperator = (
  operand: unknown,
  context: CustomOperatorContext,
) => (item: unknown) => boolean

export type CustomOperatorRegistration =
  | CustomOperator
  | {
      byService: Record<string, CustomOperator>
    }

/** Feathers-specific transport for an adapter-backed atomic transaction. */
export type FeathersTransaction = (
  feathers: FeathersClient,
  operations: readonly AdapterTransactionOperation[],
) => Promise<readonly unknown[]>

export interface FeathersTransactionsOptions {
  /** Application-provided atomic transaction service. Defaults to `api/transactions`. */
  serviceName?: string
  /** Params passed to the transaction service's `create` call. */
  params?: FeathersParams
}

export interface FeathersTransactionResult {
  data: Array<{ status: 'fulfilled'; value?: unknown } | { status: 'rejected'; reason: unknown }>
}

/** Error returned when a Feathers transaction contains rejected operations. */
export class FeathersTransactionError extends Error {
  readonly result: FeathersTransactionResult

  constructor(result: FeathersTransactionResult) {
    const rejected = result.data.filter(entry => entry.status === 'rejected').length
    super(`Feathers transaction rejected ${rejected} operation${rejected === 1 ? '' : 's'}`)
    this.name = 'FeathersTransactionError'
    this.result = result
  }
}

/**
 * Adapt an application-provided Feathers service to Figbird's atomic transaction
 * capability. The service receives `{ serial: true, calls }` with method/path/args
 * tuples and returns `{ data }` with ordered `{ status, value/reason }` entries.
 * It must honor serial execution and roll the entire transaction back when any
 * entry rejects. This helper does not create the server endpoint.
 */
export function feathersTransactions({
  serviceName = 'api/transactions',
  params,
}: FeathersTransactionsOptions = {}): FeathersTransaction {
  return async (feathers, operations) => {
    const service = feathers.service(serviceName)
    if (typeof service.create !== 'function') {
      throw new Error(`Method create not found on service ${serviceName}`)
    }
    const result = await service.create(
      {
        serial: true,
        calls: operations.map(operation => [
          operation.method,
          operation.serviceName,
          ...operation.args,
        ]),
      },
      params,
    )
    if (!isFeathersTransactionResult(result) || result.data.length !== operations.length) {
      throw new Error(`Feathers transaction service "${serviceName}" returned an invalid result`)
    }
    if (result.data.some(entry => entry.status === 'rejected')) {
      throw new FeathersTransactionError(result)
    }
    return result.data.map(entry => (entry.status === 'fulfilled' ? entry.value : undefined))
  }
}

function isFeathersTransactionResult(value: unknown): value is FeathersTransactionResult {
  if (
    !value ||
    typeof value !== 'object' ||
    !Array.isArray((value as FeathersTransactionResult).data)
  ) {
    return false
  }
  return (value as FeathersTransactionResult).data.every(
    entry =>
      entry &&
      typeof entry === 'object' &&
      (entry.status === 'fulfilled' || entry.status === 'rejected'),
  )
}

/**
 * Custom connection-event subscriber for `FeathersAdapter`. Receives the
 * adapter's built-in Socket.IO/Primus subscription as `defaultSubscribe`, so apps
 * can either decorate it (e.g. gating `connected`/`reconnected` behind a custom
 * `notification-ready` auth event) or replace it completely.
 */
export type ConnectionEventsSubscriber = (
  handler: (event: AdapterConnectionEvent) => void,
  defaultSubscribe: (handler: (event: AdapterConnectionEvent) => void) => () => void,
) => () => void

export interface FeathersAdapterOptions {
  /** Experimental. Request commit revisions on compatible services. */
  revisions?: boolean | ((serviceName: string) => boolean)
  idField?: IdFieldType
  /**
   * The field a function `idField` reads, which figbird can't see into. Naming it
   * lets writes wait for pending creates they reference and `.all()` refetches look
   * rows up by id. A string `idField` names itself; the default reads `id` or `_id`.
   */
  idFieldName?: string
  updatedAtField?: UpdatedAtFieldType
  defaultPageSize?: number
  defaultPageSizeWhenFetchingAll?: number
  /**
   * Teach the client to evaluate custom query operators locally, so queries using
   * them stay realtime-mergeable instead of classifying server-authoritative.
   *
   * This is a correctness contract: the predicate must reproduce the server's
   * membership semantics for the operator exactly — figbird will trust it to decide
   * which realtime events belong in which query results.
   *
   * @example
   * operators: {
   *   $asOf: asOf => item => isEffectiveOn(item, asOf),
   *   $visibleAt: {
   *     byService: {
   *       'api/posts': visibleAt => item => isVisibleAt(item, visibleAt),
   *     },
   *   },
   * }
   */
  operators?: Record<string, CustomOperatorRegistration>
  /** Pagination used when a service has no entry in `pagination`. Defaults to offset. */
  defaultPagination?: FeathersPagination
  /** Pagination overrides selected by Feathers service path. */
  pagination?: Record<string, FeathersPagination>
  /** Opt-in atomic transaction transport. Omit when the backend has no such capability. */
  transactions?: FeathersTransaction
  /** Classify application-specific notification payloads that must not enter the entity cache. */
  isInvalidationEvent?: (event: RealtimeEventContext) => boolean
  /**
   * Customize or decorate how `FeathersAdapter` subscribes to transport connection
   * events (`connected`, `reconnected`, `disconnected`, `error`, `reconnect-failed`).
   * Useful when HTTP reads run separately from an authenticated notification socket.
   */
  connectionEvents?: ConnectionEventsSubscriber
  /**
   * Send plain gets of one service that start in the same tick as one find by ids.
   * Off by default: the server answers them through `find`, which is only right for
   * a service whose `find` returns the same rows as its `get` to the same caller.
   * A function chooses per service, to leave out one that has no `find` or whose
   * `get` does work of its own.
   */
  batchGets?: boolean | ((serviceName: string) => boolean)
}

/**
 * Helper function to normalize timestamps to epoch milliseconds
 */
function toEpochMs(ts: Timestamp): number | null {
  if (ts == null) return null
  if (typeof ts === 'number') return ts
  if (typeof ts === 'string') {
    return new Date(ts).getTime()
  }
  return ts instanceof Date ? ts.getTime() : null
}

export class FeathersAdapter<TQuery = Record<string, unknown>> implements Adapter<
  FeathersParams<TQuery>,
  FeathersFindMeta,
  TQuery
> {
  feathers: FeathersClient
  #idField: IdFieldType
  #idFieldNames: ReadonlySet<string>
  readonly revisions?: FeathersRevisions
  #batchGets: (serviceName: string) => boolean
  readonly #getBatches = new Map<string, Map<string | number, PendingGet>>()
  #updatedAtField: UpdatedAtFieldType
  #defaultPageSize: number | undefined
  #defaultPageSizeWhenFetchingAll: number | undefined
  #operators: Record<string, CustomOperatorRegistration>
  #defaultPagination: FeathersPagination | undefined
  #pagination: Record<string, FeathersPagination>
  #isInvalidationEvent: ((event: RealtimeEventContext) => boolean) | undefined
  #connectionEvents: ConnectionEventsSubscriber | undefined
  transaction?: Adapter['transaction']
  findByIds?: Adapter['findByIds']

  /** Names of custom operators registered for every service. */
  get customOperators(): readonly string[] {
    return Object.entries(this.#operators)
      .filter(([, registration]) => typeof registration === 'function')
      .map(([name]) => name)
  }

  /** Names of global and service-scoped custom operators available on a service. */
  customOperatorsFor(serviceName: string): readonly string[] {
    return Object.entries(this.#operators)
      .filter(
        ([, registration]) =>
          typeof registration === 'function' || registration.byService[serviceName] !== undefined,
      )
      .map(([name]) => name)
  }

  /**
   * Helper to merge query parameters while maintaining type safety
   */
  #mergeQueryParams(
    params: FeathersParams<TQuery> | undefined,
    additionalQuery: Record<string, unknown>,
  ): FeathersParams<TQuery> {
    return {
      ...params,
      query: { ...params?.query, ...additionalQuery } as TQuery,
    }
  }

  constructor(
    feathers: FeathersClientLike,
    {
      idField = defaultIdField,
      idFieldName,
      updatedAtField = (item: unknown) => {
        const obj = item as Record<string, unknown>
        return (obj.updatedAt ?? obj.updated_at) as string | Date | number | null | undefined
      },
      defaultPageSize,
      defaultPageSizeWhenFetchingAll,
      operators = {},
      defaultPagination,
      pagination = {},
      transactions,
      isInvalidationEvent,
      connectionEvents,
      batchGets = false,
      revisions,
    }: FeathersAdapterOptions = {},
  ) {
    this.feathers = feathers as unknown as FeathersClient
    if (revisions) this.revisions = new FeathersRevisions(revisions)
    this.#idField = idField
    const namedIdField = typeof idField === 'string' ? idField : idFieldName
    this.#idFieldNames = new Set(
      namedIdField !== undefined ? [namedIdField] : idField === defaultIdField ? ['id', '_id'] : [],
    )
    this.#updatedAtField = updatedAtField
    this.#defaultPageSize = defaultPageSize
    this.#defaultPageSizeWhenFetchingAll = defaultPageSizeWhenFetchingAll
    this.#operators = operators
    this.#defaultPagination = defaultPagination
    this.#pagination = pagination
    this.#isInvalidationEvent = isInvalidationEvent
    this.#connectionEvents = connectionEvents
    this.#batchGets = typeof batchGets === 'function' ? batchGets : () => batchGets
    if (transactions) {
      this.transaction = operations => transactions(this.feathers, operations)
    }
    // Rows can be queried by id only through a named field; the default reads `id`
    // (or `_id`) and queries `id`.
    const [idQueryField] = this.#idFieldNames
    if (idQueryField !== undefined) {
      this.findByIds = (serviceName, ids) => this.#findByIds(serviceName, idQueryField, ids)
    }
  }

  isInvalidationEvent(event: RealtimeEventContext, current?: unknown): boolean {
    if (this.#isInvalidationEvent?.(event)) return true
    // Identical echoes can be merged. A timestamp tie between different values
    // gives no ordering, even for two patches delivered in the same batch.
    if (
      !current ||
      !event.item ||
      (event.type !== 'patched' && event.type !== 'updated') ||
      this.revisions?.enabled(event.serviceName)
    )
      return false
    const before = toEpochMs(this.#getUpdatedAt(current))
    return (
      before !== null &&
      before === toEpochMs(this.#getUpdatedAt(event.item)) &&
      !sameValue(current, event.item)
    )
  }

  #paginationFor(serviceName: string): FeathersPagination | undefined {
    return this.#pagination[serviceName] ?? this.#defaultPagination
  }

  #service(serviceName: string): FeathersService {
    return this.feathers.service(serviceName)
  }

  isRetryableError(error: Error): boolean {
    const code = 'code' in error ? error.code : undefined
    return typeof code !== 'number' || code < 400 || code === 408 || code === 429 || code >= 500
  }

  async get(
    serviceName: string,
    resourceId: string | number,
    params?: FeathersParams<TQuery>,
  ): Promise<QueryResponse<unknown, undefined>> {
    const service = this.#service(serviceName)
    if (typeof service.get !== 'function') {
      throw new Error(`Method get not found on service ${serviceName}`)
    }
    if (this.findByIds && isPlainGet(params) && this.#batchGets(serviceName))
      return this.#batchedGet(serviceName, service, resourceId)
    return this.#readGet(serviceName, service, resourceId, params)
  }

  async #readGet(
    serviceName: string,
    service: FeathersService,
    resourceId: string | number,
    params?: FeathersParams<TQuery>,
  ): Promise<GetAnswer> {
    if (this.revisions?.enabled(serviceName))
      return this.revisions.read(serviceName, await service.get(resourceId, withRevision(params)))
    return { data: await service.get(resourceId, params as FeathersParams) }
  }

  /**
   * Gets of one service asked for in the same tick go out as one find by ids. A lone
   * get, and any row the find does not return, is asked for with a real `get`, so a
   * missing or forbidden row still gets the server's own error.
   */
  #batchedGet(
    serviceName: string,
    service: FeathersService,
    resourceId: string | number,
  ): Promise<GetAnswer> {
    let batch = this.#getBatches.get(serviceName)
    if (!batch) {
      const opened = new Map<string | number, PendingGet>()
      this.#getBatches.set(serviceName, (batch = opened))
      queueMicrotask(() => {
        this.#getBatches.delete(serviceName)
        void this.#sendGetBatch(serviceName, service, opened)
      })
    }
    let waiting = batch.get(resourceId)
    if (!waiting) {
      let resolve!: PendingGet['resolve']
      const promise = new Promise<GetAnswer>(res => {
        resolve = res
      })
      batch.set(resourceId, (waiting = { promise, resolve }))
    }
    return waiting.promise
  }

  async #sendGetBatch(
    serviceName: string,
    service: FeathersService,
    batch: ReadonlyMap<string | number, PendingGet>,
  ): Promise<void> {
    const found = new Map<string, unknown>()
    if (batch.size > 1) {
      try {
        for (const row of await this.findByIds!(serviceName, [...batch.keys()])) {
          const id = this.getId(row)
          if (id !== undefined) found.set(String(id), row)
        }
      } catch {
        // Each get asks for itself below and reports its own error.
      }
    }
    for (const [id, waiting] of batch) {
      const data = found.get(String(id))
      if (data === undefined) waiting.resolve(this.#readGet(serviceName, service, id))
      else {
        // The supplying find proved this row, including when ids span several chunks.
        const revision = this.revisions?.rowRevision(data)
        waiting.resolve(revision === undefined ? { data } : { data, revision })
      }
    }
  }

  async #_find(
    serviceName: string,
    params?: FeathersParams<TQuery>,
  ): Promise<QueryResponse<unknown[], FeathersFindMeta>> {
    const service = this.#service(serviceName)
    if (typeof service.find !== 'function') {
      throw new Error(`Method find not found on service ${serviceName}`)
    }
    const { data: res, ...stamp } = this.revisions?.enabled(serviceName)
      ? this.revisions.read(serviceName, await service.find(withRevision(params)), true)
      : { data: await service.find(params as FeathersParams) }
    const requested = (params?.query as Record<string, unknown> | undefined)?.$limit
    const normalized = this.#normalizeFind(
      res as FeathersFindResult,
      typeof requested === 'number' ? requested : undefined,
    )
    return { ...normalized, ...stamp }
  }

  /**
   * A response without a reported limit (a plain array, or a page missing the
   * field) gets the requested `$limit`, falling back to the row count: a short page
   * must still read as the last one, since the limit is taken as the served size.
   */
  #normalizeFind(
    res: FeathersFindResult,
    requestedLimit?: number,
  ): QueryResponse<unknown[], FeathersFindMeta> {
    if (Array.isArray(res)) {
      return { data: res, meta: { total: -1, limit: requestedLimit ?? res.length, skip: 0 } }
    } else {
      const { data, total, limit, skip, ...rest } = res
      return {
        data,
        meta: {
          ...rest,
          total: typeof total === 'number' ? total : -1,
          limit: typeof limit === 'number' ? limit : (requestedLimit ?? data.length),
          skip: typeof skip === 'number' ? skip : 0,
        },
      }
    }
  }

  pageSource(
    serviceName: string,
  ): PageSource<FeathersParams<TQuery>, FeathersFindMeta> | undefined {
    const pagination = this.#paginationFor(serviceName)
    if (!pagination || pagination.kind === 'offset') return undefined
    return {
      ...(pagination.cursorStability !== undefined
        ? { cursorStability: pagination.cursorStability }
        : {}),
      find: (params, page) => this.#findPage(serviceName, pagination, params, page),
    }
  }

  async #findPage(
    serviceName: string,
    pagination: FeathersCursorPagination,
    params: FeathersParams<TQuery> | undefined,
    page: PageRequest,
  ): Promise<PageResponse<unknown[], FeathersFindMeta>> {
    if (!Number.isInteger(page.limit) || page.limit <= 0) {
      throw new Error(
        `Cursor pagination for "${serviceName}" requires a positive integer page size, got ${page.limit}`,
      )
    }
    if (pagination.maxPageSize !== undefined && page.limit > pagination.maxPageSize) {
      throw new Error(
        `Cursor pagination for "${serviceName}" accepts at most ${pagination.maxPageSize} rows per page, got ${page.limit}`,
      )
    }
    const service = this.#service(serviceName)
    if (typeof service.find !== 'function') {
      throw new Error(`Method find not found on service ${serviceName}`)
    }
    const input = this.#mergeQueryParams(params, pagination.query(page))
    const { data: raw, ...stamp } = this.revisions?.enabled(serviceName)
      ? this.revisions.read(serviceName, await service.find(withRevision(input)), true)
      : { data: await service.find(input as FeathersParams) }
    const normalized = this.#normalizeFind(raw as FeathersFindResult)
    const pageInfo = pagination.pageInfo(raw)
    if (typeof pageInfo.hasMore !== 'boolean') {
      throw new Error(`Cursor pagination for "${serviceName}" did not return hasMore`)
    }
    if (pageInfo.hasMore && !isPageCursor(pageInfo.endCursor)) {
      throw new Error(`Cursor pagination for "${serviceName}" returned an invalid endCursor`)
    }
    if (pageInfo.hasMore && Object.is(page.after, pageInfo.endCursor)) {
      throw new Error(`Cursor pagination for "${serviceName}" returned the same cursor twice`)
    }
    return {
      ...normalized,
      ...stamp,
      pageInfo,
      meta:
        pageInfo.total === undefined
          ? normalized.meta
          : { ...normalized.meta, total: pageInfo.total },
    }
  }

  async find(
    serviceName: string,
    params?: FeathersParams<TQuery>,
  ): Promise<QueryResponse<unknown[], FeathersFindMeta>> {
    const queryLimit = (params?.query as Record<string, unknown>)?.$limit
    if (this.#defaultPageSize && queryLimit === undefined) {
      return this.#_find(
        serviceName,
        this.#mergeQueryParams(params, { $limit: this.#defaultPageSize }),
      )
    }
    return this.#_find(serviceName, params)
  }

  /**
   * Offset services are read page by page by `$skip`, best effort: a write landing
   * between pages shifts the offsets. A create repeats a row, dropped here by id; a
   * remove steps over one, which the store looks up (`findByIds`) before reading it
   * as removed. A page that adds no new rows ends the walk unless the total says
   * rows remain past it (a page's worth of creates landed ahead of the offset), so a
   * service ignoring `$skip` or `$limit` still can't page forever.
   */
  async findAll(
    serviceName: string,
    params?: FeathersParams<TQuery>,
  ): Promise<QueryResponse<unknown[], FeathersFindMeta>> {
    const pagination = this.#paginationFor(serviceName)
    if (pagination?.kind === 'cursor') {
      return this.#findAllByCursor(serviceName, pagination, params)
    }
    const defaultPageSize = this.#defaultPageSizeWhenFetchingAll || this.#defaultPageSize
    const queryLimit = (params?.query as Record<string, unknown>)?.$limit
    const baseParams =
      defaultPageSize && queryLimit === undefined
        ? this.#mergeQueryParams(params, { $limit: defaultPageSize })
        : params || {}

    const result: QueryResponse<unknown[], FeathersFindMeta> = {
      data: [],
      meta: { total: -1, limit: 0, skip: 0 },
    }
    const seen = new Set<string | number>()
    let $skip = 0

    while (true) {
      const page = await this.#_find(serviceName, this.#mergeQueryParams(baseParams, { $skip }))

      includePage(serviceName, result, page, $skip === 0)
      const { data, meta } = page
      result.meta = { ...result.meta, ...meta }
      let progressed = false
      for (const item of data) {
        const id = this.getId(item)
        if (id !== undefined) {
          if (seen.has(id)) continue
          seen.add(id)
        }
        result.data.push(item)
        progressed = true
      }

      // allow total to be -1 to indicate that total will not be available on this endpoint
      const hasTotal = meta.total > 0
      const done =
        data.length === 0 ||
        data.length < meta.limit ||
        (!progressed && !(hasTotal && $skip + data.length < meta.total)) ||
        (hasTotal && result.data.length >= meta.total)

      if (done) return result

      $skip += data.length
    }
  }

  async #findByIds(
    serviceName: string,
    idQueryField: string,
    ids: readonly (string | number)[],
  ): Promise<unknown[]> {
    const chunks: (string | number)[][] = []
    for (let i = 0; i < ids.length; i += FIND_BY_IDS_CHUNK_SIZE) {
      chunks.push(ids.slice(i, i + FIND_BY_IDS_CHUNK_SIZE))
    }
    const pages = await Promise.all(
      chunks.map(chunk =>
        this.findAll(serviceName, { query: { [idQueryField]: { $in: chunk } } as TQuery }),
      ),
    )
    return pages.flatMap(page => page.data)
  }

  async #findAllByCursor(
    serviceName: string,
    pagination: FeathersCursorPagination,
    params?: FeathersParams<TQuery>,
  ): Promise<QueryResponse<unknown[], FeathersFindMeta>> {
    const preferredLimit = this.#defaultPageSizeWhenFetchingAll || this.#defaultPageSize || 50
    const limit =
      pagination.maxPageSize === undefined
        ? preferredLimit
        : Math.min(preferredLimit, pagination.maxPageSize)
    const result: QueryResponse<unknown[], FeathersFindMeta> = {
      data: [],
      meta: { total: -1, limit, skip: 0 },
    }
    const seen = new Set<string | number>()
    const seenCursors = new Set<PageCursor>()
    let after: PageCursor | undefined = undefined

    while (true) {
      const page = await this.#findPage(serviceName, pagination, params, {
        limit,
        ...(after !== undefined ? { after } : {}),
        includeTotal: false,
      })
      includePage(serviceName, result, page, after === undefined)
      for (const item of page.data) {
        const id = this.getId(item)
        if (id !== undefined) {
          if (seen.has(id)) continue
          seen.add(id)
        }
        result.data.push(item)
      }
      const knownTotal = result.meta.total >= 0 ? result.meta.total : page.meta.total
      result.meta = { ...result.meta, ...page.meta, total: knownTotal, limit, skip: 0 }
      if (!page.pageInfo.hasMore) {
        result.meta = { ...result.meta, total: result.data.length }
        return result
      }
      const nextCursor = page.pageInfo.endCursor
      if (seenCursors.has(nextCursor)) {
        throw new Error(`Cursor pagination for "${serviceName}" returned a repeated cursor`)
      }
      seenCursors.add(nextCursor)
      after = nextCursor
    }
  }

  mutate(serviceName: string, method: string, args: unknown[]): Promise<unknown> {
    if (
      this.revisions?.enabled(serviceName) &&
      ['create', 'patch', 'update', 'remove'].includes(method)
    ) {
      const index = method === 'patch' || method === 'update' ? 2 : 1
      const input = args.slice()
      input[index] = withRevision(input[index])
      const revisions = this.revisions
      return this.call(serviceName, method, input).then(raw => revisions.write(serviceName, raw))
    }
    return this.call(serviceName, method, args)
  }

  call(serviceName: string, method: string, args: unknown[]): Promise<unknown> {
    const service = this.#service(serviceName)
    const serviceMethod = (service as unknown as Record<string, unknown>)[method]
    if (typeof serviceMethod === 'function') {
      return serviceMethod.apply(service, args)
    }
    throw new Error(`Method ${method} not found on service ${serviceName}`)
  }

  subscribe(serviceName: string, handlers: EventHandlers): () => void {
    const service = this.#service(serviceName)

    const revisions = this.revisions
    if (revisions?.enabled(serviceName)) {
      const wrap =
        (fn: EventHandlers['created'], patch = false) =>
        (item: unknown, _seq?: unknown, stamp?: unknown, kind?: unknown) =>
          fn(item, revisions.notification(serviceName, item, stamp, patch && kind === 'row'))
      handlers = {
        created: wrap(handlers.created),
        patched: wrap(handlers.patched, true),
        updated: wrap(handlers.updated),
        removed: wrap(handlers.removed),
      }
    }
    service.on('created', handlers.created)
    service.on('updated', handlers.updated)
    service.on('patched', handlers.patched)
    service.on('removed', handlers.removed)

    return () => {
      service.off('created', handlers.created)
      service.off('updated', handlers.updated)
      service.off('patched', handlers.patched)
      service.off('removed', handlers.removed)
    }
  }

  subscribeToReconnect(handler: () => void): () => void {
    return this.subscribeToConnectionEvents(event => {
      if (event.type === 'reconnected') handler()
    })
  }

  subscribeToConnectionEvents(handler: (event: AdapterConnectionEvent) => void): () => void {
    if (!this.#connectionEvents) {
      return this.#defaultSubscribeToConnectionEvents(handler)
    }
    let active = true
    const defaultUnsubs = new Set<() => void>()
    const cleanupDefaults = () => {
      for (const unsub of defaultUnsubs) unsub()
      defaultUnsubs.clear()
    }
    const safeHandler = (event: AdapterConnectionEvent) => {
      if (active) handler(event)
    }
    const defaultSubscribe = (nextHandler: (event: AdapterConnectionEvent) => void) => {
      if (!active) return () => {}
      const unsub = this.#defaultSubscribeToConnectionEvents(event => {
        if (active) nextHandler(event)
      })
      const wrapped = () => {
        if (!defaultUnsubs.delete(wrapped)) return
        unsub()
      }
      defaultUnsubs.add(wrapped)
      return wrapped
    }
    let customUnsub: () => void
    try {
      customUnsub = this.#connectionEvents(safeHandler, defaultSubscribe)
    } catch (error) {
      active = false
      cleanupDefaults()
      throw error
    }
    return () => {
      if (!active) return
      active = false
      try {
        customUnsub()
      } finally {
        cleanupDefaults()
      }
    }
  }

  #defaultSubscribeToConnectionEvents(
    handler: (event: AdapterConnectionEvent) => void,
  ): () => void {
    const socket = this.#getSocketIoConnectionSource()
    if (!socket) {
      const source = this.#getReconnectEventSource()
      if (!source) return () => {}
      const onReconnect = () => handler({ type: 'reconnected' })
      source.on('reconnect', onReconnect)
      return () => {
        if (source.off) source.off('reconnect', onReconnect)
        else source.removeListener?.('reconnect', onReconnect)
      }
    }

    const manager = socket.io
    let disconnected = false
    let reconnectAttempt: number | undefined
    let lastReconnectError: Error | undefined
    const listeners: Array<{
      source: ConnectionEventSource
      event: string
      listener: ConnectionEventListener
    }> = []
    const listen = (
      source: ConnectionEventSource | undefined,
      event: string,
      listener: ConnectionEventListener,
    ) => {
      if (!source) return
      source.on(event, listener)
      listeners.push({ source, event, listener })
    }
    const connectionDetails = () => ({
      ...(manager?.engine?.transport?.name ? { transport: manager.engine.transport.name } : {}),
      ...(socket.id ? { connectionId: socket.id } : {}),
    })

    listen(socket, 'connect', () => {
      if (disconnected || reconnectAttempt !== undefined) {
        handler({
          type: 'reconnected',
          ...(reconnectAttempt === undefined ? {} : { attempt: reconnectAttempt }),
          ...connectionDetails(),
        })
      } else {
        handler({ type: 'connected', ...connectionDetails() })
      }
      disconnected = false
      reconnectAttempt = undefined
      lastReconnectError = undefined
    })
    listen(socket, 'disconnect', (reason: unknown) => {
      disconnected = true
      handler({
        type: 'disconnected',
        ...(typeof reason === 'string' ? { reason } : {}),
        reconnecting: socket.active === true,
      })
    })
    listen(socket, 'connect_error', (error: unknown) => {
      const captured = connectionError(error)
      // Socket.IO v4 sets socket.active === true during initial connection attempts
      // whenever auto-reconnection is enabled; only suppress connect_error once a
      // disconnect or reconnect attempt has actually occurred.
      if (disconnected || reconnectAttempt !== undefined) {
        lastReconnectError = captured
      } else {
        handler({ type: 'error', phase: 'connect', error: captured })
      }
    })
    listen(manager, 'reconnect_attempt', (attempt: unknown) => {
      if (typeof attempt !== 'number') return
      reconnectAttempt = attempt
    })
    listen(manager, 'reconnect_error', (error: unknown) => {
      lastReconnectError = connectionError(error)
    })
    listen(manager, 'reconnect_failed', () =>
      handler({
        type: 'reconnect-failed',
        ...(lastReconnectError ? { error: lastReconnectError } : {}),
      }),
    )
    if (!manager) {
      listen(socket, 'reconnect', (attempt: unknown) => {
        handler({
          type: 'reconnected',
          ...(typeof attempt === 'number' ? { attempt } : {}),
          ...connectionDetails(),
        })
        disconnected = false
        reconnectAttempt = undefined
        lastReconnectError = undefined
      })
    }

    return () => {
      for (const { source, event, listener } of listeners) {
        if (source.off) source.off(event, listener)
        else source.removeListener?.(event, listener)
      }
    }
  }

  #getSocketIoConnectionSource(): SocketIoConnectionSource | null {
    const candidates = [this.feathers.io, this.feathers.socket]
    for (const candidate of candidates) {
      if (
        candidate &&
        typeof candidate === 'object' &&
        'on' in candidate &&
        typeof candidate.on === 'function'
      ) {
        return candidate as SocketIoConnectionSource
      }
    }
    return null
  }

  #getReconnectEventSource(): ReconnectEventSource | null {
    const io = this.feathers.io as { io?: unknown } | undefined
    const candidates = [
      // socket.io v3+ emits 'reconnect' on the Manager (socket.io), not the Socket —
      // prefer it when present, otherwise fall back to the socket itself (older
      // clients and primus emit 'reconnect' directly).
      io?.io,
      io,
      this.feathers.socket,
      this.feathers.primus,
    ]

    for (const candidate of candidates) {
      if (
        candidate &&
        typeof candidate === 'object' &&
        'on' in candidate &&
        typeof candidate.on === 'function'
      ) {
        return candidate as ReconnectEventSource
      }
    }

    return null
  }

  getId(item: unknown): string | number | undefined {
    if (item == null || typeof item !== 'object') return undefined
    return typeof this.#idField === 'string'
      ? ((item as Record<string, unknown>)[this.#idField] as string | number | undefined)
      : this.#idField(item)
  }

  isIdField(_serviceName: string, field: string): boolean {
    return this.#idFieldNames.has(field)
  }

  #getUpdatedAt(item: unknown): string | Date | number | null | undefined {
    if (item == null || typeof item !== 'object') return undefined
    return typeof this.#updatedAtField === 'string'
      ? ((item as Record<string, unknown>)[this.#updatedAtField] as
          | string
          | Date
          | number
          | null
          | undefined)
      : this.#updatedAtField(item)
  }

  isItemStale(currItem: unknown, nextItem: unknown): boolean {
    const older = this.revisions?.older(currItem, nextItem)
    if (older !== undefined) return older
    const currMs = toEpochMs(this.#getUpdatedAt(currItem))
    const nextMs = toEpochMs(this.#getUpdatedAt(nextItem))

    // If either timestamp is missing, consider not stale to allow update
    if (currMs == null || nextMs == null) {
      return false
    }

    // Next is stale if its timestamp is older than current
    return nextMs < currMs
  }

  #operatorFor(name: string, context: MatcherContext | undefined): CustomOperator | undefined {
    if (!Object.hasOwn(this.#operators, name)) return undefined

    const registration = this.#operators[name]!
    if (typeof registration === 'function') return registration
    if (!context) {
      throw new Error(
        `figbird: custom operator "${name}" is service-scoped, but matcher() was called ` +
          'without a serviceName context.',
      )
    }
    return registration.byService[context.serviceName]
  }

  matcher(
    query: TQuery | undefined,
    options?: PrepareQueryOptions,
    context?: MatcherContext,
  ): (item: unknown) => boolean {
    // Registered custom operators are peeled off the top level of the query and
    // composed as predicates around the sift-based matcher for the rest.
    const q = query as Record<string, unknown> | undefined
    const rest: Record<string, unknown> = {}
    const predicates: Array<(item: unknown) => boolean> = []
    const operatorContext = { serviceName: context?.serviceName ?? '' }

    for (const [name, operand] of Object.entries(q ?? {})) {
      // An undefined operand never reaches the server, so no operator applies.
      if (operand === undefined) continue
      const handler = this.#operatorFor(name, context)
      if (handler) {
        predicates.push(handler(operand, operatorContext))
      } else {
        rest[name] = operand
      }
    }

    // Cast to Query type - the matcher function will validate and clean the query internally
    if (predicates.length === 0) return matcher(query as Query | undefined, options)

    const base = matcher(rest as Query, options)
    return item => base(item) && predicates.every(predicate => predicate(item))
  }

  itemAdded(meta: FeathersFindMeta): FeathersFindMeta {
    // If total is -1 (indicating unavailable), keep it as -1
    if (meta.total < 0) {
      return meta
    }
    return { ...meta, total: meta.total + 1 }
  }

  itemRemoved(meta: FeathersFindMeta): FeathersFindMeta {
    // If total is -1 (indicating unavailable), keep it as -1
    if (meta.total < 0) {
      return meta
    }
    return { ...meta, total: Math.max(0, meta.total - 1) }
  }

  emptyMeta(): FeathersFindMeta {
    return { total: -1, limit: 0, skip: 0 }
  }

  findMeta(window: { total: number; limit: number; skip: number }): FeathersFindMeta {
    return window
  }
}

function connectionError(value: unknown): Error {
  if (value instanceof Error) return value
  if (typeof value === 'object' && value !== null && 'message' in value) {
    return new Error(String(value.message))
  }
  return new Error(String(value))
}
