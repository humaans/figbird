import type { QueryPage } from '../adapters/queryPage.js'
import { createQueryId } from './queryIdentity.js'
import type { QueryStore } from './queryStore.js'
import type {
  ProcessedCacheEvent,
  QueryChange,
  QueryConfig,
  QueryDescriptor,
  QueryExecutionOptions,
  QueryState,
} from './queryTypes.js'
import { validateStaleTime } from './staleTime.js'

type QueryRefStore<TMeta extends Record<string, unknown>> = Pick<
  QueryStore<unknown, TMeta, unknown>,
  | 'getQueryPage'
  | 'materialize'
  | 'subscribe'
  | 'ensureFresh'
  | 'getQueryState'
  | 'getQueryRows'
  | 'getFetchedRevision'
  | 'discardInFlight'
  | 'refetch'
  | 'reconcile'
  | 'applyVisibleEvent'
  | 'registerReconnectQuery'
>

function validateExecutionOptions(
  options: QueryExecutionOptions | undefined,
): QueryExecutionOptions {
  if (options?.staleTime === undefined) return options ?? {}
  return {
    ...options,
    staleTime: validateStaleTime(options.staleTime, 'query(): staleTime'),
  }
}

// a lightweight query reference object to make it easy
// subscribe to state changes and read query data
// this is only a ref and does not contain state itself, it instead
// references all the state from the shared figbird query state
/**
 * Lightweight reference to a query in the shared Figbird store.
 * Provides helpers to subscribe to updates, get snapshots, and refetch.
 */
export class QueryRef<
  T,
  TQueryType = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  #queryId: string
  #desc: QueryDescriptor
  #config: QueryConfig<T, TQueryType>
  #queryStore: QueryRefStore<TMeta>

  constructor({
    desc,
    config,
    queryStore,
  }: {
    desc: QueryDescriptor
    config: QueryConfig<T, TQueryType>
    queryStore: QueryRefStore<TMeta>
  }) {
    this.#queryId = createQueryId(desc, config)
    this.#desc = desc
    this.#config = config
    this.#queryStore = queryStore
  }

  /** Returns internal details of this query reference (for debugging/testing). */
  details(): { queryId: string; desc: QueryDescriptor; config: QueryConfig<T, TQueryType> } {
    return {
      queryId: this.#queryId,
      desc: this.#desc,
      config: this.#config,
    }
  }

  /** Returns a stable hash representing descriptor + config. */
  hash(): string {
    return this.#queryId
  }

  /**
   * Subscribes to this query's state. Triggers fetching if needed.
   * Returns an unsubscribe function.
   */
  subscribe(
    fn: (state: QueryState<T, TMeta>) => void,
    options?: QueryExecutionOptions,
  ): () => void {
    const validatedOptions = validateExecutionOptions(options)
    this.#queryStore.materialize(this)
    return this.#queryStore.subscribe<T>(this.#queryId, fn, validatedOptions)
  }

  /**
   * Re-run the store's subscribe-time freshness check without adding a listener.
   * Relational refs use this when a stricter subscriber joins an already-live tree.
   */
  ensureFresh(options?: QueryExecutionOptions): void {
    const validatedOptions = validateExecutionOptions(options)
    this.#queryStore.materialize(this)
    this.#queryStore.ensureFresh(this.#queryId, validatedOptions)
  }

  /** Returns the latest known state for this query, if available. */
  getSnapshot(): QueryState<T, TMeta> | undefined {
    this.#queryStore.materialize(this)
    return this.#queryStore.getQueryState<T>(this.#queryId)
  }

  /** Canonical rows for internal assembly; public get snapshots remain scalar. @internal */
  getRows(): unknown[] {
    this.#queryStore.materialize(this)
    return this.#queryStore.getQueryRows(this.#queryId)
  }

  /** Normalized current page, including realtime changes to rows and totals. @internal */
  getPage(): QueryPage {
    this.#queryStore.materialize(this)
    return this.#queryStore.getQueryPage(this.#queryId)
  }

  /** Orders this query's last committed fetch against other queries' fetches. @internal */
  fetchedRevision(): number {
    this.#queryStore.materialize(this)
    return this.#queryStore.getFetchedRevision(this.#queryId)
  }

  /** Drop this query, and the response on its way, if nothing observes it. @internal */
  discardInFlight(): void {
    this.#queryStore.discardInFlight(this.#queryId)
  }

  /** Triggers a refetch for this query. */
  refetch(options?: Omit<QueryExecutionOptions, 'staleTime'>): void {
    this.#queryStore.materialize(this)
    return this.#queryStore.refetch(this.#queryId, undefined, options)
  }

  /** Route an event-driven refetch through the store's reconciliation gate. @internal */
  reconcile(changes?: readonly QueryChange[]): void {
    this.#queryStore.materialize(this)
    this.#queryStore.reconcile(this.#queryId, changes)
  }

  /** Apply a value-only update to an already-visible row. @internal */
  applyVisibleEvent(event: ProcessedCacheEvent): void {
    this.#queryStore.materialize(this)
    this.#queryStore.applyVisibleEvent(this.#queryId, event)
  }

  /** Register this ref as a composite query's reconnect sentinel. @internal */
  registerReconnectReconciliation(): () => void {
    this.#queryStore.materialize(this)
    return this.#queryStore.registerReconnectQuery(this.#queryId)
  }
}
