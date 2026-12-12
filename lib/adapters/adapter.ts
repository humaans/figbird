/**
 * Generic response wrapper for all operations
 * - For find-like operations, include meta (e.g. pagination info)
 * - For get-like operations, adapters may omit meta entirely
 */
export type QueryResponse<TData, TMeta = undefined> = {
  data: TData
  /** Decimal commit revision covering this whole response. */
  revision?: string
} & (TMeta extends undefined ? Record<never, never> : { meta: TMeta })

/** A native page response always carries normalized continuation information. */
export type PageResponse<TData, TMeta> = QueryResponse<TData, TMeta> & {
  pageInfo: PageInfo
}

/** A stable, serializable token suitable for transport and query-cache identity. */
export type PageCursor = string | number

/** Opaque page request passed to adapters that support native pagination. */
export interface PageRequest {
  limit: number
  /** Adapter-issued continuation from the preceding page. */
  after?: PageCursor
  /** Only the first page asks the server to calculate a total. */
  includeTotal: boolean
}

/** Adapter-neutral page information consumed by the query engine. */
export type PageInfo = (
  | { hasMore: false }
  | {
      hasMore: true
      /** Opaque continuation to pass to the next page request. */
      endCursor: PageCursor
    }
) & {
  total?: number
}

/**
 * Service-level native pagination capability. Sequential sources issue opaque
 * continuations, so later pages must be rebuilt after an earlier page changes.
 */
export interface PageSource<TParams, TMeta> {
  /**
   * `ordering` promises that a cursor remains valid when every explicit filter
   * and ordering input is unchanged. This enables visible, non-window-changing
   * updates to merge locally; omit it for conservative reconciliation on every
   * realtime event.
   */
  cursorStability?: 'ordering'
  find(params: TParams | undefined, page: PageRequest): Promise<PageResponse<unknown[], TMeta>>
}

/**
 * Event handlers for real-time updates
 */
export interface EventHandlers {
  created: (item: unknown, revision?: string) => void
  updated: (item: unknown, revision?: string) => void
  patched: (item: unknown, revision?: string) => void
  removed: (item: unknown, revision?: string) => void
}

/** A transport event before Figbird decides whether its payload is a complete entity. */
export interface RealtimeEventContext {
  serviceName: string
  type: keyof EventHandlers
  item: unknown
}

/** Transport lifecycle facts an adapter can expose for observability. */
export type AdapterConnectionEvent =
  | { type: 'connected'; transport?: string; connectionId?: string }
  | {
      type: 'disconnected'
      reason?: string
      reconnecting: boolean
    }
  | {
      type: 'reconnected'
      attempt?: number
      transport?: string
      connectionId?: string
    }
  | { type: 'error'; phase: 'connect' | 'reconnect'; error: Error }
  | { type: 'reconnect-failed'; error?: Error }

/** Service context supplied when the adapter evaluates a query locally. */
export interface MatcherContext {
  serviceName: string
}

/** One mutation inside an adapter-backed atomic transaction. */
export interface AdapterTransactionOperation {
  serviceName: string
  method: 'create' | 'update' | 'patch' | 'remove'
  args: readonly unknown[]
}

/**
 * Unified adapter interface
 * The adapter is service-agnostic and works with unknown items
 * Type safety comes from the Schema, not the adapter
 */
export interface Adapter<
  TParams = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
  TQuery = Record<string, unknown>,
> {
  /** Optional commit ordering for an authenticated service scope. */
  revisions?:
    | {
        enabled(serviceName: string): boolean
        behind(serviceName: string, revision: string): boolean
        canMerge?(serviceName: string, item: unknown, revision: string): boolean
        needsRead(serviceName: string, item: unknown): boolean
      }
    | undefined
  // Required core methods
  get(
    serviceName: string,
    resourceId: string | number,
    params?: TParams,
  ): Promise<QueryResponse<unknown, TMeta | undefined>>

  find(serviceName: string, params?: TParams): Promise<QueryResponse<unknown[], TMeta>>

  /** Return the native pagination capability for a service, if configured. */
  pageSource?(serviceName: string): PageSource<TParams, TMeta> | undefined

  findAll(serviceName: string, params?: TParams): Promise<QueryResponse<unknown[], TMeta>>

  /**
   * Optional: read the rows with these ids that still exist, in any order. A
   * complete-set (`.all()`) response read page by page can miss a row when another
   * is removed between pages; before reading a row it lacks as removed, the store
   * asks here. Only ids this answer omits count as removed. A rejected lookup
   * leaves those ids unverified. Without this method, the walk is authoritative.
   */
  findByIds?:
    | ((serviceName: string, ids: readonly (string | number)[]) => Promise<unknown[]>)
    | undefined

  /**
   * Dispatch an arbitrary service method, passing the arguments through as given.
   * Custom query reads use this when present. Older adapters may omit it.
   */
  call?(serviceName: string, method: string, args: unknown[]): Promise<unknown>

  /**
   * Dispatch CRUD writes and custom write methods, passing the arguments through as given.
   * Custom query reads fall back to this on adapters without call().
   */
  mutate(serviceName: string, method: string, args: unknown[]): Promise<unknown>

  /**
   * Execute mutations in array order within one atomic commit. Each operation
   * must see earlier writes, so callers can create a record before referencing
   * its client-generated id. Return one result per operation in the same order.
   * Omit this capability when the backend cannot guarantee
   * all-or-nothing commit semantics; Figbird never falls back to sequential
   * requests.
   */
  transaction?:
    | ((operations: readonly AdapterTransactionOperation[]) => Promise<readonly unknown[]>)
    | undefined

  /** Return false when retrying a failed query cannot help. Errors retry by default. */
  isRetryableError?(error: Error): boolean

  // Optional real-time support
  subscribe?(serviceName: string, handlers: EventHandlers): () => void

  /**
   * Return true for application-specific notification payloads that invalidate an
   * entity without containing its complete value. ID-only create/update/patch
   * payloads are invalidations automatically and do not need to be classified here.
   */
  isInvalidationEvent?(event: RealtimeEventContext, current?: unknown): boolean

  // Optional reconnect support. Adapters should call the handler when the transport
  // reconnects after a period where realtime events may have been missed.
  subscribeToReconnect?(handler: () => void): () => void

  /** Optional detailed transport lifecycle for devtools and diagnostics. */
  subscribeToConnectionEvents?(handler: (event: AdapterConnectionEvent) => void): () => void

  /**
   * Read an item's id, or `undefined` when absent. Pure extraction — whether a
   * missing id is noteworthy is the store's call (it warns on event/fetch paths
   * and stays silent on presence checks), not the adapter's.
   */
  getId(item: unknown): string | number | undefined

  /**
   * Optional: whether `field` of the service's rows holds the id `getId` reads.
   * Figbird follows a relation by entity key only when it targets the destination's
   * id field: a write then waits for a pending create it references, a relational
   * filter finds the related row directly, and a relation whose rows are all cached
   * starts from them. Without it, writes don't wait, relational filters match related
   * rows by field value, and such relations always fetch.
   */
  isIdField?(serviceName: string, field: string): boolean

  isItemStale(currItem: unknown, nextItem: unknown): boolean

  // Matcher is typed with TQuery but works with unknown items
  matcher(
    query: TQuery | undefined,
    options?: unknown,
    context?: MatcherContext,
  ): (item: unknown) => boolean

  /**
   * Optional: names of custom query operators the app has taught this adapter to
   * evaluate on every service.
   */
  customOperators?: readonly string[]

  /**
   * Optional service-aware custom operator lookup. The returned names include
   * globally supported operators and operators supported for this service.
   */
  customOperatorsFor?(serviceName: string): readonly string[]

  // Meta transformation methods
  itemAdded(meta: TMeta): TMeta
  itemRemoved(meta: TMeta): TMeta

  // Initialize empty meta to avoid unsafe casts
  emptyMeta(): TMeta

  /**
   * Meta for a find answered locally from the cache: the store knows the window it
   * computed (`total`/`limit`/`skip`), but only the adapter knows the meta envelope
   * its consumers expect those numbers in.
   */
  findMeta(window: { total: number; limit: number; skip: number }): TMeta
}

/**
 * Resolve the operators an adapter can evaluate for one service, including the
 * legacy global-only contract.
 */
export function locallySupportedOperators(
  adapter: Pick<Adapter, 'customOperators' | 'customOperatorsFor'>,
  serviceName: string,
): ReadonlySet<string> {
  return new Set(adapter.customOperatorsFor?.(serviceName) ?? adapter.customOperators ?? [])
}

// Helper types to extract adapter properties
// oxlint-disable-next-line @typescript-eslint/no-explicit-any
export type AdapterParams<A> = A extends Adapter<infer P, any, any> ? P : never
// oxlint-disable-next-line @typescript-eslint/no-explicit-any
export type AdapterFindMeta<A> = A extends Adapter<any, infer M, any> ? M : never
// oxlint-disable-next-line @typescript-eslint/no-explicit-any
export type AdapterQuery<A> = A extends Adapter<any, any, infer Q> ? Q : never
