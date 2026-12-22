import { systemClock, type Clock, type ClockTimer } from './clock.js'
import { replicaOf } from './entityReplica.js'
import { compileQueryMaintenance, queryPolicy, type QueryMaintenance } from './queryMaintenance.js'
import { buildFetchCommit, OverlappingReads, type StoreResponse } from './fetchCommit.js'
import { queryPage, EMPTY_PAGE, type QueryPage } from '../adapters/queryPage.js'
import { ReconcileScheduler, type ReconcilePreparation } from './reconcileScheduler.js'
import { commitQuery, deleteQuery } from './queryRows.js'
import { QueryRetention } from './queryRetention.js'
import type { ChangeTransaction, Adapter } from '../adapters/adapter.js'
import { isEphemeralQuery } from './queryIdentity.js'
import { type FigbirdEventEmitter, type TraceCause } from './events.js'
import { QueryTelemetry } from './queryTelemetry.js'
import type { MutationActivity } from './mutationTracker.js'
import { MutationExecutor } from './mutationExecutor.js'
import { type RegisteredMutation, type ScheduledMutationControl } from './mutationQueue.js'
import { confirmedRemovals, FetchEventJournal } from './fetchRebase.js'
import {
  commitLocalAnswer,
  readLocal,
  seedFromCache,
  planGetRefresh,
  type LocalAnswer,
  type LocalReadContext,
} from './localQueryRead.js'
import {
  QueryConnectionCoordinator,
  type ContinuitySource,
  type ReconnectJitter,
  type VisibilitySource,
} from './queryConnection.js'
import {
  DEFAULT_RETRIES,
  QUERY_FETCH_HISTORY_LIMIT,
  QueryFetchRunner,
  type FetchContext,
  type FetchExecution,
  type QueryFetchHistoryEntry,
  type QueryFetchStats,
  type RetryDelay,
} from './queryFetchRunner.js'
import type { ServicePolicy } from './queryOperators.js'
import type { ForeignKey, Schema } from './schema.js'
import {
  applyRelatedChange,
  applyVisibleEventToQuery,
  createServiceState,
  replayFetchedQueryFromEvents,
  updateQueriesFromEvent,
} from './windowMaintenance.js'
import {
  alreadySees,
  entityKey,
  isFetchedValue,
  isIdOnlyPayload,
  queryOfParams,
  type EntityKey,
  type Event,
  type ItemId,
  type MutationDescriptor,
  type PageRemovalListener,
  type PreviousRows,
  type ProcessedProjectionEvent,
  type ProcessedServerEvent,
  type ProcessedCacheEvent,
  type Query,
  type QueryConfig,
  type QueryDescriptor,
  type QueryExecutionOptions,
  type QueryState,
  type QueuedEvent,
  type QueryChange,
  type QueryInvalidation,
  type RealtimeInvalidation,
  type ServiceState,
} from './queryTypes.js'
import { defaultRetryDelay } from './retryDelay.js'
import { normalizeError } from './errors.js'
import { BoundaryFailures } from './renderReadLease.js'
import { isWithinStaleTime } from './staleTime.js'
import { SyncLedger } from './syncLedger.js'
import { compareValues, type ValueComparator } from './sort.js'

export { QUERY_FETCH_HISTORY_LIMIT }
export type {
  ContinuitySource,
  QueryFetchHistoryEntry,
  QueryFetchStats,
  ReconnectJitter,
  RetryDelay,
  VisibilitySource,
}

interface ServiceBatch {
  incoming: QueuedEvent[]
  // Lane changes already advanced the replica. Only their query effects remain.
  applied: ProcessedCacheEvent[]
  confirmed: ProcessedServerEvent[]
  invalidations: RealtimeInvalidation[]
}

function serviceChanges(incoming: QueuedEvent[] = []): ServiceBatch {
  return { incoming, applied: [], confirmed: [], invalidations: [] }
}

/** A transaction projects all its writes before any filter runs. Save the
 * first value of each changed row, even across services and repeated writes. */
function rowsBeforeBatch(batch: ReadonlyMap<string, ServiceBatch>): PreviousRows | undefined {
  const before = new Map<string, Map<EntityKey, unknown>>()
  for (const [serviceName, { applied }] of batch) {
    for (const event of applied) {
      if (event.mode !== 'optimistic') continue
      let rows = before.get(serviceName)
      if (!rows) before.set(serviceName, (rows = new Map()))
      if (!rows.has(event.itemId)) rows.set(event.itemId, event.previousItem)
    }
  }
  return before.size ? before : undefined
}

interface AppliedEventEffect {
  event: ProcessedCacheEvent
  cause?: TraceCause
  reconcileQueryIds: Set<string>
  queryEffects?: Map<string, 'merged' | 'reconcile'>
}

/** One request per query, with all causes when tracing is active. */
interface Refresh {
  causes?: readonly TraceCause[] | undefined
  /** Every change that asked for the refresh. Absent when something else did. */
  changes?: readonly QueryChange[] | undefined
}
type RefreshPlan = Map<string, Refresh>

interface QueryExecution<TMeta> extends FetchExecution {
  readonly serviceName: string
  readonly listeners: Set<(state: QueryState<unknown, TMeta>) => void>
  /** Listeners that may stop holding an unbounded retry chain; see `holdsRetry`. */
  readonly retryHolds: Map<(state: QueryState<unknown, TMeta>) => void, () => boolean>
  fetchedRevision: number
  verifyingStaleRead?: boolean
  overlappingReads?: OverlappingReads
}

export const DEFAULT_STALE_TIME = 5 * 60_000
export const DEFAULT_GC_TIME = 30 * 60_000

/**
 * Realtime-touched rows no query references that a service keeps anyway (see
 * #trimUnreferencedEntities). A cached row is the event's known previous value:
 * window merges use it to prove an entering row is new, and relational filters to
 * skip refetches when a dependency's filtered fields didn't change, or to match a
 * root row against its related row. Without it both fall back to a refetch, so the
 * most recently changed rows are worth keeping — but only up to a bound.
 */
export const MAX_RETAINED_UNREFERENCED_ENTITIES = 5000

export interface DevtoolsCacheEditResult {
  ok: boolean
  error?: string
  traceId?: number
}

/**
 * Internal query store managing entities, queries, and subscriptions.
 */
export class QueryStore<
  TParams = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
  TQuery = Record<string, unknown>,
> {
  #adapter: Adapter<TParams, TMeta, TQuery>
  readonly #operators = new Map<string, ServicePolicy>()
  readonly localOperators: ReadonlySet<string>
  #telemetry: QueryTelemetry
  #mutationExecutor: MutationExecutor

  #realtime = new Map<string, () => void>()
  readonly #clock: Clock
  #retention: QueryRetention
  #connection: QueryConnectionCoordinator<TMeta>
  #fetchRunner: QueryFetchRunner<TParams, TMeta, TQuery>
  #disposed = false
  #dependencyOwners = new Map<string, number>()
  /** Per service, realtime-touched keys nothing referenced, oldest touch first. */
  #unreferencedEntities = new Map<string, Set<EntityKey>>()
  #globalListeners: Set<(state: Map<string, ServiceState<TMeta>>) => void> = new Set()
  #processedEventListeners: Set<(event: ProcessedCacheEvent) => void> = new Set()
  #pageRemovals = new Map<string, Set<PageRemovalListener>>()
  #invalidationListeners: Set<(event: QueryInvalidation) => void> = new Set()
  #projectionSettlementListeners: Set<(event: ProcessedProjectionEvent) => void> = new Set()

  #state: Map<string, ServiceState<TMeta>> = new Map()
  #executions = new Map<string, QueryExecution<TMeta>>()
  /** Whether each query's rows are as current as the server could make them. */
  readonly #sync = new SyncLedger()
  /** Gets that owe a refetch and are waiting to see whether a find out now brings their row. */
  readonly #waitingGets = new Map<string, Map<string, { manual: boolean }>>()
  #nextQueryGeneration = 1
  #fetchRevision = 0

  #fetchEventJournal = new FetchEventJournal()

  // Scheduling owns pending work; query snapshots retain its diagnostic pending flag.
  #reconciliation: ReconcileScheduler
  #staleTime: number

  #defaultSort: Record<string, number> | undefined
  #compare: ValueComparator
  #warnedMissingIdServices: Set<string> = new Set()

  #batch = new Map<string, ServiceBatch>()
  #batchTimer: ClockTimer | null = null
  readonly #eventBatchInterval: number
  #flushingEvents = false
  // Query ids whose listener notification has been deferred to the next microtask
  // (see #scheduleDeferredNotify). Null when nothing is scheduled.
  #deferredNotifyQueryIds: Set<string> | null = null

  constructor({
    adapter,
    eventBatchInterval = 100,
    staleTime = DEFAULT_STALE_TIME,
    gcTime = DEFAULT_GC_TIME,
    reconcileCooldown = 2000,
    retry = DEFAULT_RETRIES,
    retryDelay = defaultRetryDelay,
    reconnectJitter = [0, 3000],
    visibility,
    continuity,
    defaultSort,
    compare = compareValues,
    foreignKeys,
    schema,
    clock = systemClock,
  }: {
    adapter: Adapter<TParams, TMeta, TQuery>
    eventBatchInterval?: number | undefined
    /** Default age (ms) for skipping mount-time revalidation. */
    staleTime?: number
    gcTime?: number
    /**
     * Minimum interval (ms) between event-driven refetches of one query — burst
     * safety for server-window/server-authoritative reconciliation. The first
     * event refetches immediately (leading edge); further events within the
     * window coalesce into one guaranteed trailing refetch. `0` disables.
     */
    reconcileCooldown?: number
    /** Failed fetches to retry. Defaults to 3; `false` disables retries. */
    retry?: number | false
    /** Fixed or computed delay before each retry. Defaults to 1s, 2s, 4s, capped at 30s. */
    retryDelay?: RetryDelay
    /** Random delay before reconnect sweeps. A number means `[0, number]`; `0` disables. */
    reconnectJitter?: ReconnectJitter
    /** Visibility source for hidden-tab gating. Defaults to `document`. */
    visibility?: VisibilitySource
    /** Tells the store whether realtime events were missed. Defaults to every reconnect. */
    continuity?: ContinuitySource
    /**
     * The backend's implicit ordering for queries without `$sort` (e.g.
     * `{ createdAt: -1, id: -1 }`). Lets window maintenance place realtime items
     * into unsorted windows locally instead of refetching. Must mirror the
     * server's actual default order — divergence shows up as misplaced rows
     * until the next fetch.
     */
    defaultSort?: Record<string, number>
    /**
     * The backend's value ordering for sorting rows locally (nulls, collation,
     * value types). Defaults to `compareValues`. Like `defaultSort`, it must
     * mirror the server's actual order.
     */
    compare?: ValueComparator
    /** Direct `one` relations by service path; writes wait for the creates they reference. */
    foreignKeys?: ReadonlyMap<string, readonly ForeignKey[]>
    schema?: Schema | undefined
    /** @internal Deterministic policy time for tests. */
    clock?: Clock
  }) {
    this.localOperators = new Set(adapter.customOperators)
    for (const { path, queryOperators } of Object.values(schema?.services ?? {})) {
      if (queryOperators) this.#operators.set(path, queryOperators)
    }
    this.#clock = clock
    this.#retention = new QueryRetention(
      gcTime,
      queryId => {
        if (this.#listenerCount(queryId) > 0) return
        this.#vacuum({ queryId })
      },
      clock,
    )
    this.#adapter = adapter
    this.#defaultSort = defaultSort
    this.#compare = compare
    this.#eventBatchInterval = eventBatchInterval
    this.#telemetry = new QueryTelemetry()
    this.#mutationExecutor = new MutationExecutor({
      adapter,
      ...(foreignKeys !== undefined ? { foreignKeys } : {}),
      cache: {
        replica: serviceName => replicaOf(this.#ensureService(serviceName)),
        ingest: (serviceName, event, cause) => this.#ingest(serviceName, event, 'mutation', cause),
        invalidate: (serviceName, ids, cause) => {
          const replica = replicaOf(this.#ensureService(serviceName))
          const { invalidations } = this.#eventsFor(serviceName)
          if (ids) {
            for (const id of ids) {
              const itemId = entityKey(id)
              replica.invalidateRow(itemId)
              invalidations.push({
                mode: 'invalidation',
                serviceName,
                itemId,
                ...(cause ? { cause } : {}),
              })
            }
          } else {
            replica.invalidate()
            invalidations.push({ mode: 'invalidation', serviceName, ...(cause ? { cause } : {}) })
          }
          this.#flushEvents()
        },
        project: (change, immediate, cause) => this.#applyProjection(change, immediate, cause),
        settle: ({ authoritativeEvent, visibleEvent, recheck }, cause) => {
          if (recheck)
            this.#eventsFor(recheck.serviceName).invalidations.push({
              mode: 'invalidation',
              ...recheck,
            })
          // Acknowledgements protect in-flight fetches even when an overlay hides them.
          if (authoritativeEvent) {
            this.#fetchEventJournal.record([authoritativeEvent])
            this.#eventsFor(authoritativeEvent.serviceName).confirmed.push(authoritativeEvent)
          }
          if (visibleEvent?.mode === 'server')
            this.#eventsFor(visibleEvent.serviceName).applied.push(visibleEvent)
          else this.#applyProjection(visibleEvent, false, cause)
        },
        flush: () => this.#flushEvents(),
        release: effects => {
          if (effects.projection)
            deliver(
              'projection-settlement',
              this.#projectionSettlementListeners,
              effects.projection,
            )
          this.#requestAll(new Map([...effects.queryIds].map(queryId => [queryId, {}])))
        },
        prune: serviceName => this.#pruneService(serviceName),
      },
      telemetry: this.#telemetry,
    })
    this.#reconciliation = new ReconcileScheduler(
      reconcileCooldown,
      {
        prepare: (queryId, force) => this.#prepareReconcile(queryId, force),
        notify: queryId => this.#notify(new Set([queryId])),
        fetch: (queryId, causes) => {
          this.#emitReconcileStarted(queryId, causes)
          this.refetch(queryId, { reason: 'reconcile', ...(causes ? { causes: [...causes] } : {}) })
        },
        pendingChanged: (queryId, pending) => {
          this.#transactOverService(queryId, (service, query) => {
            if (query) commitQuery(service, { ...query, pending })
          })
        },
        decision: (queryId, decision, causes) =>
          this.#emitReconcileDecision(queryId, decision, causes),
        merge: (left, right) => this.#telemetry.merge(left, right),
      },
      clock,
    )
    this.#staleTime = staleTime
    this.#fetchRunner = new QueryFetchRunner(
      {
        adapter: this.#adapter,
        clock: this.#clock,
        telemetry: this.#telemetry,
        fetchEventJournal: this.#fetchEventJournal,
        flushPendingEvents: serviceName => {
          if (this.#batch.has(serviceName)) this.#flushEvents()
        },
        getExecution: queryId => this.#executions.get(queryId),
        getQuery: queryId => this.#getQuery(queryId),
        getService: serviceName => this.#state.get(serviceName),
        hasRetryOwner: (queryId, unbounded) => this.#hasRetryOwner(queryId, unbounded),
        readLocal: query => readLocal(query, this.#localReadContext),
        syncSeq: serviceName => this.#sync.seq(serviceName),
        stampRequest: serviceName => {
          const service = this.#state.get(serviceName)
          return service ? replicaOf(service).stamp() : 0
        },
        markFetching: queryId => this.#fetching({ queryId }),
        commitResponse: input => {
          const serviceName = this.#executions.get(input.queryId)?.serviceName
          // An answer older than the one the query already holds never replaces it.
          if (
            input.source === 'server' &&
            serviceName !== undefined &&
            this.#sync.isResponseSuperseded(serviceName, input.queryId, input.syncedAt)
          ) {
            this.#discardFetchedResponse(input.queryId)
          } else {
            this.#fetched(input)
          }
        },
        discardResponse: queryId => this.#discardFetchedResponse(queryId),
        markFailed: (queryId, error) => this.#fetchFailed({ queryId, error }),
        afterFetchAttempt: serviceName => {
          const service = this.#state.get(serviceName)
          if (service && service.queries.size === 0) {
            this.#pruneService(serviceName)
          }
          this.#trimUnreferencedEntities(serviceName)
          this.#requestWaitingGets(serviceName)
        },
      },
      { retry, retryDelay },
    )
    this.#connection = new QueryConnectionCoordinator(
      {
        clock: this.#clock,
        staleTime: this.#staleTime,
        telemetry: this.#telemetry,
        reconciliation: this.#reconciliation,
        require: queryId => this.#require(queryId),
        adapter: this.#adapter,
        isDisposed: () => this.#disposed,
        getState: () => this.#state,
        listenerCount: queryId => this.#listenerCount(queryId),
        missedEvents: () => {
          for (const serviceName of this.#state.keys()) this.#invalidateService(serviceName)
        },
      },
      {
        reconnectJitter,
        ...(visibility ? { visibility } : {}),
        ...(continuity ? { continuity } : {}),
      },
    )
  }

  assertActive(): void {
    if (this.#disposed) throw new Error('figbird: instance has been disposed')
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#retention.dispose()
    let firstError: unknown
    const run = (fn: () => void) => {
      try {
        fn()
      } catch (error) {
        firstError ??= error
      }
    }
    run(() => this.#connection.dispose())
    for (const unsubscribe of this.#realtime.values()) run(unsubscribe)
    this.#realtime.clear()
    this.#reconciliation.dispose()
    if (this.#batchTimer) this.#batchTimer.cancel()
    for (const execution of this.#executions.values()) execution.cancelRetry?.()
    this.#state.clear()
    this.#executions.clear()
    this.#sync.clear()
    this.#waitingGets.clear()
    this.#dependencyOwners.clear()
    this.#unreferencedEntities.clear()
    this.#batch.clear()
    this.#globalListeners.clear()
    this.#processedEventListeners.clear()
    this.#pageRemovals.clear()
    this.#invalidationListeners.clear()
    this.#projectionSettlementListeners.clear()
    this.#fetchEventJournal.clear()
    this.#telemetry.dispose()
    this.#mutationExecutor.dispose()
    if (firstError !== undefined) throw firstError
  }

  // Public store API
  /** The value comparator every local sort uses, including relational assembly's. */
  get compare(): ValueComparator {
    return this.#compare
  }

  /** The instance's observability event emitter — the store is its single owner. */
  get events(): FigbirdEventEmitter {
    return this.#telemetry.events
  }

  /** The executor's read-only mutation activity. */
  get mutations(): MutationActivity {
    return this.#mutationExecutor.activity
  }

  /** Whether an observability consumer is currently attached. @internal */
  isObservabilityActive(): boolean {
    return this.#telemetry.active
  }

  /** Returns the entire store state map keyed by service name. */
  getState(): Map<string, ServiceState<TMeta>> {
    return this.#state
  }

  /** Returns the state for a specific service by name. */
  getServiceState(serviceName: string): ServiceState<TMeta> | undefined {
    return this.#state.get(serviceName)
  }

  /** Apply an in-memory entity edit from an attached devtool without touching the server. */
  editCacheEntity(serviceName: string, itemId: ItemId, item: unknown): DevtoolsCacheEditResult {
    const service = this.#state.get(serviceName)
    const key = entityKey(itemId)
    const previousItem = service?.entities.get(key)
    if (!service || previousItem === undefined) {
      return { ok: false, error: `Entity ${serviceName} #${String(itemId)} is not cached` }
    }
    const nextId = this.#peekId(item)
    if (nextId === undefined || entityKey(nextId) !== key) {
      return { ok: false, error: 'Edited JSON must retain the entity ID' }
    }

    const cause = this.#telemetry.cause('manual')
    const traceId = cause?.traceId
    const event: ProcessedCacheEvent = {
      mode: 'local',
      ...(cause === undefined ? {} : { cause }),
      serviceName,
      type: 'patched',
      item,
      previousItem,
      itemId: key,
    }
    replicaOf(service).editLocal(key, item)
    const touched = new Set<string>()
    updateQueriesFromEvent(
      this.#eventContext(service, id => touched.add(id)),
      event,
    )
    if (touched.size > 0) this.#notify(touched)
    else deliver('global', this.#globalListeners, this.getState())
    // Let relational queries recompute filters and assembled values from the edit.
    // Consumers distinguish this source from authoritative server events, so this
    // remains a purely local operation and never schedules a reconciliation fetch.
    deliver('processed-event', this.#processedEventListeners, event)
    this.#telemetry.emit({
      kind: 'cache:updated',
      ...(traceId === undefined ? {} : { traceId }),
      source: 'devtools',
      serviceName,
      type: 'patched',
      itemId,
      item,
      previousItem,
      queryEffects: [...touched].map(queryId => ({ queryId, outcome: 'merged' })),
    })
    return { ok: true, ...(traceId === undefined ? {} : { traceId }) }
  }

  /** Returns the current state for a query by id, if present. */
  getQueryState<T>(queryId: string): QueryState<T, TMeta> | undefined {
    return this.#getQuery(queryId)?.state as QueryState<T, TMeta> | undefined
  }

  getQueryRows(queryId: string): unknown[] {
    return this.#getQuery(queryId)?.rows.data ?? []
  }

  getQueryPage(queryId: string): QueryPage {
    const query = this.#getQuery(queryId)
    if (!query || query.state.status !== 'success') return EMPTY_PAGE
    return queryPage({
      rows: query.rows.data,
      hiddenRows: query.maintenance.isProjection ? query.hiddenRows : undefined,
      sentAt: query.maintenance.isProjection ? query.membershipSentAt : undefined,
      meta: query.state.meta,
      query: queryOfParams(query.desc.params),
      pageInfo: query.state.pageInfo,
      allPages: 'allPages' in query.config && query.config.allPages === true,
    })
  }

  getQueryStats(queryId: string): QueryFetchStats | undefined {
    const stats = this.#executions.get(queryId)?.stats
    if (!stats) return undefined
    return { ...stats, history: [...stats.history] }
  }

  /** @internal Shared by every Suspense-readable query of this instance. */
  readonly boundaryFailures = new BoundaryFailures()

  /** @internal Checkpoint for distinguishing this render's fetches from cached results. */
  get fetchRevision(): number {
    return this.#fetchRevision
  }

  /** @internal Position of a query's last committed fetch among all fetches; 0 before the first. */
  getFetchedRevision(queryId: string): number {
    return this.#executions.get(queryId)?.fetchedRevision ?? 0
  }

  /**
   * @internal Remove a query nothing observes while its request is out, so that the
   * response is dropped with it. A settled query stays cached.
   */
  discardInFlight(queryId: string): void {
    if (this.#listenerCount(queryId) > 0) return
    if (this.#executions.get(queryId)?.inFlight === undefined) return
    this.#vacuum({ queryId })
  }

  getQueryGeneration(queryId: string): number | undefined {
    return this.#executions.get(queryId)?.generation
  }

  /**
   * Ensures that backing state exists for the given QueryRef by creating
   * service/query structures on first use.
   */
  materialize<T, TQueryType>(queryRef: {
    details(): { queryId: string; desc: QueryDescriptor; config: QueryConfig<T, TQueryType> }
  }): void {
    this.assertActive()
    const { queryId, desc, config } = queryRef.details()

    if (!this.#getQuery(queryId)) {
      this.#retention.retain(queryId)
      this.#executions.set(queryId, {
        serviceName: desc.serviceName,
        generation: this.#nextQueryGeneration++,
        fetchedRevision: 0,
        listeners: new Set(),
        retryHolds: new Map(),
      })

      const storedConfig = config as QueryConfig<unknown, unknown>
      const replica = replicaOf(this.#ensureService(desc.serviceName))
      const maintenance = compileQueryMaintenance({
        desc,
        config: storedConfig,
        defaultSort: this.#defaultSort,
        compare: this.#compare,
        operators: this.#operators.get(desc.serviceName),
        isDraft: item => replica.isDraft(item),
        isIdField: field => this.#adapter.isIdField?.(desc.serviceName, field) ?? false,
        localOperators: this.localOperators,
        matcher: filters => this.#resolveMatcher(desc.serviceName, storedConfig, filters),
      })

      const cached = seedFromCache(
        { queryId, desc, config: storedConfig, maintenance },
        this.#localReadContext,
      )
      // A seed a settled query vouches for owes no first fetch: `ensureFresh` revalidates
      // it like any warm query. Any other query still owes one, whatever its fetch policy.
      if (!config.skip && cached?.fetchedAt === undefined) this.#owe(queryId)
      this.#transactOverService(queryId, service => {
        commitQuery(service, {
          queryId,
          desc,
          config: storedConfig,
          maintenance,
          pending: this.#reconciliation.isPending(queryId),
          ...(cached?.fetchedAt === undefined ? {} : { fetchedAt: cached.fetchedAt }),
          state: {
            ...(cached
              ? { status: 'success' as const, data: cached.data }
              : { status: 'loading' as const, data: null }),
            meta: cached?.meta ?? this.#adapter.emptyMeta(),
            isFetching: !config.skip && !cached,
            error: null,
          },
        })
      })
    }
  }

  /**
   * Subscribe to a query state by id. Triggers fetches if needed.
   * Returns an unsubscribe function.
   */
  subscribe<T>(
    queryId: string,
    fn: (state: QueryState<T, TMeta>) => void,
    options: QueryExecutionOptions = {},
  ): () => void {
    const q = this.#getQuery(queryId)
    if (!q) return () => {}

    this.#retention.cancel(queryId)
    this.ensureFresh(queryId, options)

    const removeListener = this.#addListener(queryId, fn, options.holdsRetry)

    this.#subscribeToRealtime(queryId)

    const shouldVacuum = isEphemeralQuery(q.config)
    return () => {
      removeListener()
      if (this.#listenerCount(queryId) > 0) return
      if (!shouldVacuum) {
        this.#retention.retain(queryId)
        return
      }
      // React can unsubscribe and resubscribe within one commit (React 18's
      // useSyncExternalStore, StrictMode effects). Vacuum after the current task so
      // that resubscribe keeps the result instead of refetching it. Window pages
      // (also gcOnUnsubscribe) get the same grace; swr revalidates what they keep.
      queueMicrotask(() => {
        if (!this.#disposed && this.#listenerCount(queryId) === 0) this.#vacuum({ queryId })
      })
    }
  }

  /** Subscribe to any store state changes across all services. */
  subscribeToStateChanges(fn: (state: Map<string, ServiceState<TMeta>>) => void): () => void {
    return subscribe(this.#globalListeners, fn)
  }

  /**
   * Subscribe to realtime events after they've been applied to the entity cache.
   * Used internally for relational-filter invalidation; each event carries the
   * previous entity so listeners can detect which fields changed.
   */
  subscribeToProcessedEvents(fn: (event: ProcessedCacheEvent) => void): () => void {
    return subscribe(this.#processedEventListeners, fn)
  }

  subscribeToPageRemovals(serviceName: string, fn: PageRemovalListener): () => void {
    const listeners = this.#pageRemovals.get(serviceName) ?? new Set<PageRemovalListener>()
    this.#pageRemovals.set(serviceName, listeners)
    listeners.add(fn)
    return () => {
      listeners.delete(fn)
      if (!listeners.size) this.#pageRemovals.delete(serviceName)
    }
  }

  /** Row and service changes that bypass the entity cache. */
  subscribeToInvalidations(fn: (event: QueryInvalidation) => void): () => void {
    return subscribe(this.#invalidationListeners, fn)
  }

  /** Automatic refreshes only. Manual service refreshes already fetch cursor pages. */
  subscribeToRealtimeInvalidations(fn: (event: RealtimeInvalidation) => void): () => void {
    return this.subscribeToInvalidations(event => {
      if (event.mode === 'invalidation') fn(event)
    })
  }

  /** Subscribe to cumulative optimistic transitions after their record lane drains. */
  subscribeToProjectionSettlements(fn: (event: ProcessedProjectionEvent) => void): () => void {
    return subscribe(this.#projectionSettlementListeners, fn)
  }

  /** @internal Recheck a root filter against a change to one of its dependencies. */
  reapplyQuery(queryId: string, event: ProcessedCacheEvent): void {
    const service = this.#serviceFor(queryId)
    if (!service) return
    const modified = new Set<string>()
    const result = applyRelatedChange(
      this.#eventContext(service, id => modified.add(id)),
      queryId,
      event,
    )
    this.#notify(modified)
    // DevTools edits stay in memory. An optimistic change waits for its own
    // write to settle before asking the server about an uncertain result.
    if (result !== 'reconcile' || event.mode === 'local') return
    if (
      event.mode === 'optimistic' &&
      this.#mutationExecutor.deferQueryIds(event.mutationLaneKey, [queryId])
    )
      return
    this.reconcile(queryId, [event])
  }

  /**
   * Ensure a realtime subscription exists for a service even before any query
   * against it is subscribed. Used by relational-filter invalidation, which needs
   * events from dependency services the consumer never queries directly.
   */
  ensureRealtimeSubscription(serviceName: string): () => void {
    this.assertActive()
    this.#dependencyOwners.set(serviceName, (this.#dependencyOwners.get(serviceName) ?? 0) + 1)
    this.#subscribeToRealtimeService(serviceName)
    let released = false
    return () => {
      if (released) return
      released = true
      const count = (this.#dependencyOwners.get(serviceName) ?? 1) - 1
      if (count > 0) this.#dependencyOwners.set(serviceName, count)
      else this.#dependencyOwners.delete(serviceName)
      this.#pruneService(serviceName)
    }
  }

  /** Number of active subscribers for a query — powers figbird.inspect(). */
  getSubscriberCount(queryId: string): number {
    return this.#listenerCount(queryId)
  }

  /**
   * Ensure a materialized query satisfies a subscriber's freshness tolerance.
   * `staleTime` is not part of query identity: a later, stricter subscriber must be
   * able to revalidate an already-live query without rebuilding its subscription.
   */
  ensureFresh(queryId: string, options: QueryExecutionOptions = {}): void {
    const q = this.#getQuery(queryId)
    if (!q) return

    if (q.state.isFetching && options.graph) {
      this.#telemetry.attachGraph(queryId, options.graph)
    }

    const staleTime = options.staleTime ?? this.#staleTime
    const isFresh =
      isWithinStaleTime(q.fetchedAt, staleTime, this.#clock.now()) ||
      (options.fetchedAfter !== undefined &&
        (this.#executions.get(queryId)?.fetchedRevision ?? 0) > options.fetchedAfter)
    if (
      this.#reconciliation.isPending(queryId) ||
      (q.state.status === 'success' &&
        q.config.fetchPolicy === 'swr' &&
        !q.state.isFetching &&
        !isFresh) ||
      (q.state.error !== null && !q.state.isFetching)
    ) {
      const context: FetchContext = {
        reason: 'subscription',
        ...this.#causeContext('subscription'),
        ...(options.graph ? { graph: [options.graph] } : {}),
      }
      // The runner queues a follow-up if a fetch is already in flight.
      this.#fetchRunner.dispatch(queryId, context)
    }
  }

  /** Refetch a specific query by id. */
  refetch(
    queryId: string,
    context?: FetchContext,
    options: Omit<QueryExecutionOptions, 'staleTime'> = {},
  ): void {
    const q = this.#getQuery(queryId)
    if (!q) return
    const fetchContext = context ?? {
      reason: 'manual' as const,
      ...this.#causeContext('manual'),
      ...(options.graph ? { graph: [options.graph] } : {}),
    }

    if (fetchContext.reason === 'manual' && this.#batch.has(q.desc.serviceName)) {
      const before = this.#executions.get(queryId)?.inFlight
      this.#flushEvents()
      // A refill started by this batch already covers the manual request.
      if (before !== this.#executions.get(queryId)?.inFlight) return
    }
    this.#fetchRunner.dispatch(queryId, fetchContext)
  }

  /** Route an event-driven refetch through cooldown and visibility handling. @internal */
  reconcile(queryId: string, changes: readonly QueryChange[] = []): void {
    const query = this.#getQuery(queryId)
    if (changes.length && changes.every(change => alreadySees(query, change))) return
    this.#require(queryId, changes.length ? changes : undefined)
    this.#reconciliation.request(queryId)
  }

  /** Replace/remove a row already visible in one query without changing membership. @internal */
  applyVisibleEvent(queryId: string, event: ProcessedCacheEvent): void {
    const service = this.#serviceFor(queryId)
    if (!service) return
    const touched = new Set<string>()
    applyVisibleEventToQuery(
      this.#eventContext(service, id => touched.add(id)),
      queryId,
      event,
    )
    this.#notify(touched)
  }

  /** Keep a composite query's sentinel in the reconnect sweep while events are controller-owned. */
  registerReconnectQuery(queryId: string): () => void {
    return this.#connection.registerReconnectQuery(queryId)
  }

  /** Perform a service mutation and update the store from the result. */
  mutate(desc: MutationDescriptor): Promise<unknown> {
    return this.registerMutation(desc).promise
  }

  get supportsTransactions(): boolean {
    return this.#mutationExecutor.supportsTransactions
  }

  transaction(descs: readonly MutationDescriptor[]): Promise<void> {
    return this.#mutationExecutor.transaction(descs)
  }

  mutateConfirmedDirect(desc: MutationDescriptor): Promise<unknown> {
    return this.#mutationExecutor.mutateConfirmedDirect(desc)
  }

  registerMutation(
    desc: MutationDescriptor,
    control?: ScheduledMutationControl,
  ): RegisteredMutation {
    return this.#mutationExecutor.registerMutation(desc, control)
  }

  #nextReadId = 1

  /** Custom reads share adapter dispatch with custom writes, never their lifecycle. */
  async read(
    serviceName: string,
    method: string,
    args: unknown[],
    queryId?: string,
  ): Promise<unknown> {
    this.assertActive()
    const readId = this.#nextReadId++
    const startedAt = this.#clock.now()
    this.#telemetry.emit({
      kind: 'read:start',
      readId,
      serviceName,
      method,
      args,
      ...(queryId === undefined ? {} : { queryId }),
    })
    try {
      const result = await (this.#adapter.call
        ? this.#adapter.call(serviceName, method, args)
        : this.#adapter.mutate(serviceName, method, args))
      this.#telemetry.emit({
        kind: 'read:end',
        ...(queryId === undefined ? {} : { queryId }),
        readId,
        serviceName,
        method,
        durationMs: this.#clock.now() - startedAt,
      })
      return result
    } catch (error) {
      this.#telemetry.emit({
        kind: 'read:error',
        ...(queryId === undefined ? {} : { queryId }),
        readId,
        serviceName,
        method,
        durationMs: this.#clock.now() - startedAt,
        error: normalizeError(error),
      })
      throw error
    }
  }

  call(serviceName: string, method: string, args: unknown[]): Promise<unknown> {
    return this.#mutationExecutor.call(serviceName, method, args)
  }

  registerCall(
    serviceName: string,
    method: string,
    args: unknown[],
    control?: ScheduledMutationControl,
  ): RegisteredMutation {
    return this.#mutationExecutor.registerCall(serviceName, method, args, control)
  }

  #applyProjection(
    event: ProcessedProjectionEvent | null,
    immediate: boolean,
    cause?: TraceCause,
  ): void {
    if (this.#disposed || !event) return
    const change = cause ? { ...event, cause } : event
    this.#fetchEventJournal.record([change])
    this.#eventsFor(change.serviceName).applied.push(change)
    if (immediate) this.#flushEvents()
  }

  // Query lifecycle
  #hasRetryOwner(queryId: string, unbounded: boolean): boolean {
    const execution = this.#executions.get(queryId)
    if (!execution) return false
    for (const listener of execution.listeners) {
      if (!unbounded || (execution.retryHolds.get(listener)?.() ?? true)) return true
    }
    return false
  }

  readonly #localReadContext: LocalReadContext<TMeta> = {
    sync: this.#sync,
    service: serviceName => this.#state.get(serviceName),
    hasOptimisticCreate: (serviceName, id) =>
      this.#mutationExecutor.hasOptimisticCreate(serviceName, id),
    isIdField: (serviceName, field) => this.#adapter.isIdField?.(serviceName, field) ?? false,
    now: () => this.#clock.now(),
    findMeta: window => this.#adapter.findMeta(window),
  }

  /** Record that a query's rows may have stopped matching the server, to reconcile later. */
  #owe(queryId: string): void {
    this.#require(queryId)
    this.#reconciliation.markPending(queryId)
  }

  /** Count a moment a query's rows may have stopped matching the server. */
  #require(queryId: string, changes?: readonly QueryChange[]): void {
    const execution = this.#executions.get(queryId)
    if (execution) execution.unseen = changes && execution.unseen?.concat(changes)
    const serviceName = execution?.serviceName
    if (serviceName === undefined || !this.#state.has(serviceName)) return
    this.#sync.requireQuery(serviceName, queryId)
  }

  #fetching({ queryId }: { queryId: string }): void {
    this.#reconciliation.settle(queryId)
    const execution = this.#executions.get(queryId)
    if (execution) {
      delete execution.followup
      delete execution.overlappingReads
      execution.unseen = []
    }
    // This is the only listener-notifying transition reachable synchronously from
    // a React render (useQuery → suspensePromise → root/relation setup → subscribe
    // → QueryFetchRunner → here); everything past `await` is already async. Deferring
    // the notification (not the state write — the fetch still starts synchronously
    // and warm reads are unaffected) keeps other subscribed components from being
    // updated mid-render.
    this.#scheduleDeferredNotify(
      this.#transactOverService(queryId, (service, query) => {
        if (!query) return

        commitQuery(service, {
          ...query,
          // error and loading states both restart as a clean loading state.
          state:
            query.state.status === 'success'
              ? { ...query.state, isFetching: true }
              : {
                  status: 'loading' as const,
                  data: null,
                  meta: query.state.meta,
                  isFetching: true,
                  error: null,
                },
        })
      }),
    )
  }

  #fetched({
    queryId,
    result,
    source,
    syncedAt,
    sentAt,
    journalEvents,
    cause,
  }: {
    queryId: string
    result: StoreResponse<TMeta>
    source: 'cache' | 'server'
    syncedAt: number | undefined
    sentAt?: number | undefined
    journalEvents: readonly ProcessedCacheEvent[]
    cause?: TraceCause
  }): void {
    const execution = this.#executions.get(queryId)
    if (!execution) return
    const { serviceName, inFlight } = execution
    const service = this.#state.get(serviceName)
    const query = service?.queries.get(queryId)
    if (!service || !query) return
    const touched = new Set([queryId])
    const touch = (id: string) => touched.add(id)
    const fetchedAt = this.#clock.now()
    const getId = this.#getIdReader(query.desc.serviceName)
    const plan = buildFetchCommit({
      service,
      query,
      result,
      source,
      journalEvents,
      verifyingStaleRead: execution.verifyingStaleRead === true,
      overlappingReads: execution.overlappingReads,
      pendingMutationEvents: this.#mutationExecutor.overlayEvents(query.desc.serviceName),
      getId,
      isItemStale: (current, next) => this.#adapter.isItemStale(current, next),
      meta: ('meta' in result ? result.meta : undefined) || this.#adapter.emptyMeta(),
      fetchedAt,
      sentAt,
      ...(cause === undefined ? {} : { cause }),
    })
    const peers = execution.overlappingReads?.recheck
    delete execution.overlappingReads
    if (peers?.size) this.#requestAll(new Map([...peers].map(id => [id, {}])))
    if (plan === 'stale') {
      return this.#fetchFailed({
        queryId,
        error: new Error(
          `figbird: ${serviceName} returned an older row that conflicts with the query after a second read`,
        ),
      })
    }
    if (plan === 'verify-stale-read' || plan === null)
      return this.#discardFetchedResponse(queryId, plan === 'verify-stale-read')
    delete execution.verifyingStaleRead
    for (const laneKey of plan.deferredMutationLaneKeys) {
      this.#mutationExecutor.deferQueryIds(laneKey, [queryId])
    }
    const visibleChanges = this.#applyEntityEvents(
      service,
      serviceName,
      serviceChanges(plan.entityEvents),
      touch,
    )
    commitQuery(service, plan.query, 'fetch')
    execution.fetchedRevision = ++this.#fetchRevision
    // Replay changes that arrived while the request was in flight.
    if (plan.replayEvents.length > 0) {
      replayFetchedQueryFromEvents(
        this.#eventContext(service, touch),
        queryId,
        // Replay the projection after the response rebased it. A verified
        // deletion can leave a pending patch with no row to project.
        plan.replayEvents.flatMap((event): ProcessedCacheEvent | [] => {
          if (event.mode !== 'optimistic' || event.type === 'removed') return event
          const item = replicaOf(service).getProjected(event.itemId)
          return item === undefined ? [] : { ...event, item }
        }),
      )
    }
    if (source === 'server' && syncedAt !== undefined) {
      this.#sync.recordAnswer(serviceName, queryId, syncedAt)
    }
    if (
      source === 'server' &&
      (visibleChanges.length || queryPolicy(query.maintenance).rowSource === 'entities')
    ) {
      const answer = service.queries.get(queryId)!
      for (const sibling of service.queries.values()) {
        if (!sibling.state.isFetching || sibling.desc.method !== 'find' || sibling.serverDecided)
          continue
        const policy = queryPolicy(sibling.maintenance)
        if (!policy.mergeEvents || policy.rowSource !== 'entities') continue
        const pending = this.#executions.get(sibling.queryId)
        if (!pending?.inFlight) continue
        pending.overlappingReads ??= new OverlappingReads()
        pending.overlappingReads.observe(sibling, answer, visibleChanges)
      }
    }
    const eventEffects = this.#updateQueriesForEvents({
      service,
      processedEvents: visibleChanges,
      touch,
      excludeQueryId: queryId,
    })
    this.#notify(touched)

    const requests: RefreshPlan = new Map()
    this.#publishEffects(eventEffects, requests)
    for (const id of plan.recheck) this.#planRefresh(requests, id)
    this.#finishFetch(queryId, inFlight, requests)
    this.#requestAll(requests)
  }

  /** The answer that landed already includes every change that asked for another read. */
  #seesEverything(queryId: string): boolean {
    const execution = this.#executions.get(queryId)
    const query = this.#getQuery(queryId)
    if (!query || !execution?.unseen?.length || query.state.error) return false
    if (!execution.unseen.every(change => alreadySees(query, change))) return false
    execution.unseen = []
    this.#sync.satisfyQuery(execution.serviceName, queryId)
    return true
  }

  /** A listener may already have started the next read. Only the dispatch
   * that still owns the token may consume its queued follow-up. */
  #finishFetch(queryId: string, dispatch: symbol | undefined, requests?: RefreshPlan): void {
    const execution = this.#executions.get(queryId)
    if (!execution || execution.inFlight !== dispatch) {
      requests?.delete(queryId)
      return
    }
    const followup = execution.followup
    if (!followup) return

    delete execution.followup
    if (!requests?.has(queryId) && this.#seesEverything(queryId)) {
      this.#reconciliation.settle(queryId)
      return
    }
    // The explicit follow-up also satisfies any automatic recheck for this read.
    requests?.delete(queryId)
    if (execution.listeners.size) {
      this.#fetchRunner.dispatch(queryId, followup)
    } else {
      const query = this.#getQuery(queryId)
      if (!query) return
      if (query.state.error || queryPolicy(query.maintenance).realtimeStrategy !== 'manual') {
        this.#owe(queryId)
      }
    }
  }

  #fetchFailed({ queryId, error }: { queryId: string; error: Error }): void {
    const execution = this.#executions.get(queryId)
    const inFlight = execution?.inFlight
    if (execution) {
      delete execution.verifyingStaleRead
      delete execution.overlappingReads
    }
    const touched = this.#transactOverService(queryId, (service, query) => {
      if (!query) return

      commitQuery(service, {
        ...query,
        state:
          query.state.status === 'success'
            ? { ...query.state, isFetching: false, error }
            : {
                status: 'error',
                data: null,
                meta: this.#adapter.emptyMeta(),
                isFetching: false,
                error,
              },
      })
    })
    // Mark pending before #notify so a listener that synchronously calls refetch()
    // starts its attempt after this failure's seq.
    if (!this.#disposed && (this.#adapter.isRetryableError?.(error) ?? true)) {
      this.#owe(queryId)
    }
    this.#notify(touched)
    this.#finishFetch(queryId, inFlight)
  }

  /** Discard an unsafe response and reconcile from a fresh journal cursor. */
  #discardFetchedResponse(queryId: string, verifyingStaleRead = false): void {
    // Journal overflow or a racing change invalidates even a verification read.
    const execution = this.#executions.get(queryId)
    if (execution) execution.verifyingStaleRead = verifyingStaleRead
    const touched = this.#transactOverService(queryId, (service, query) => {
      if (!query) return
      commitQuery(service, {
        ...query,
        state: { ...query.state, isFetching: false },
      })
    })

    this.#require(queryId)
    // A queued explicit refresh satisfies the recheck even in a hidden tab.
    if (execution?.followup) this.#finishFetch(queryId, execution.inFlight)
    else {
      this.#reconciliation.request(queryId, {
        force: false,
        ...this.#causeContext('fetch-rebase'),
      })
    }
    // An immediate reconciliation has already restored isFetching=true; hidden
    // or inactive queries expose the settled state and remain pending instead.
    this.#notify(touched)
  }

  // Realtime event handling
  #subscribeToRealtime(queryId: string): void {
    const query = this.#getQuery(queryId)
    if (!query || query.config.skip) return

    this.#subscribeToRealtimeService(query.desc.serviceName)
  }

  #subscribeToRealtimeService(serviceName: string): void {
    // check if already subscribed to the events of this service
    if (this.#disposed || this.#realtime.has(serviceName)) return
    if (!this.#adapter.subscribe) return // Real-time not supported by this adapter

    const on = (type: Event['type']) => (item: unknown, transaction?: ChangeTransaction) =>
      this.#ingest(serviceName, { type, item, transaction }, 'realtime')
    const unsubscribe = this.#adapter.subscribe(serviceName, {
      created: on('created'),
      updated: on('updated'),
      patched: on('patched'),
      removed: on('removed'),
    })
    this.#realtime.set(serviceName, unsubscribe)
  }

  #emitRealtime(serviceName: string, type: Event['type'], item: unknown): TraceCause | undefined {
    if (!this.#telemetry.active) return undefined
    const cause = this.#telemetry.cause('realtime')
    this.#telemetry.emit({
      kind: 'realtime',
      ...(cause ? { traceId: cause.traceId } : {}),
      serviceName,
      type,
      itemId: this.#getIdWarn(serviceName, item),
      item,
    })
    return cause
  }

  #eventsFor(serviceName: string): ServiceBatch {
    let events = this.#batch.get(serviceName)
    if (!events) {
      events = serviceChanges()
      this.#batch.set(serviceName, events)
    }
    return events
  }

  #ingest(
    serviceName: string,
    event: Event,
    source: 'mutation' | 'realtime',
    mutationCause?: TraceCause,
  ): void {
    if (this.#disposed) return
    const { type, transaction } = event
    for (const item of Array.isArray(event.item) ? event.item : [event.item]) {
      const cause =
        source === 'realtime' ? this.#emitRealtime(serviceName, type, item) : mutationCause
      this.#eventsFor(serviceName).incoming.push({
        mode: 'server',
        source,
        serviceName,
        type,
        item,
        transactionId: transaction?.id,
        sees: transaction?.sees,
        ...(cause ? { cause } : {}),
      })
    }

    if (this.#flushingEvents || !this.#batch.size) return
    if (source === 'mutation' || !this.#eventBatchInterval) this.#flushEvents()
    else
      this.#batchTimer ??= this.#clock.setTimeout(() => {
        this.#batchTimer = null
        this.#flushEvents()
      }, this.#eventBatchInterval)
  }

  /** Both fetches and live events advance the same confirmed rows. A pending
   * write can mask the published change, but never the journal's server fact. */
  #applyEntityEvents(
    service: ServiceState<TMeta>,
    serviceName: string,
    batch: ServiceBatch,
    touch: (id: string) => void,
  ): ProcessedCacheEvent[] {
    const processedEvents: ProcessedCacheEvent[] = []
    replicaOf(service).applyEvents({
      serviceName,
      events: batch.incoming,
      isInvalidation: (event, itemId, current) => {
        if (event.source !== 'realtime' || event.type === 'removed') return false
        const { type, item, cause } = event
        if (
          !isIdOnlyPayload(item) &&
          !this.#adapter.isInvalidationEvent?.({ serviceName, type, item }, current)
        )
          return false
        batch.invalidations.push({
          mode: 'invalidation',
          serviceName,
          itemId,
          transactionId: event.transactionId,
          ...(cause ? { cause } : {}),
        })
        return true
      },
      getId: this.#getIdReader(serviceName),
      isItemStale: (current, next) => this.#adapter.isItemStale(current, next),
      rebase: (confirmed, previous) => {
        this.#fetchEventJournal.record([confirmed])
        batch.confirmed.push(confirmed)
        return this.#mutationExecutor.rebase(confirmed, previous)
      },
      processedEvents,
    })
    // An overlay can hide a deletion from the visible event stream. Use
    // confirmed identity for every source, including verified omissions.
    const context = this.#eventContext(service, touch)
    const removals = confirmedRemovals(batch.confirmed)
    const listeners = this.#pageRemovals.get(serviceName)
    if (listeners && removals.length) {
      const keys = new Set(removals.map(event => event.itemId))
      const isRemoved = (row: unknown) => {
        const id = service.getId(row)
        return id !== undefined && keys.has(entityKey(id))
      }
      // A paginated list swaps in the new prefix once all pages have refreshed.
      const at = replicaOf(service).stamp()
      for (const apply of listeners) {
        const id = apply(isRemoved, at)
        if (id !== undefined) touch(id)
      }
    }
    for (const event of removals) {
      for (const id of service.itemQueryIndex.get(event.itemId) ?? []) {
        const query = service.queries.get(id)
        if (
          query?.desc.method === 'find' &&
          queryPolicy(query.maintenance).responseMode === 'projection'
        )
          applyVisibleEventToQuery(context, id, event)
      }
    }
    return processedEvents
  }

  #eventContext(service: ServiceState<TMeta>, touch: (id: string) => void) {
    return {
      service,
      touch,
      itemAdded: (meta: TMeta) => this.#adapter.itemAdded(meta),
      itemRemoved: (meta: TMeta) => this.#adapter.itemRemoved(meta),
    }
  }

  #updateQueriesForEvents({
    service,
    processedEvents,
    touch,
    excludeQueryId,
  }: {
    service: ServiceState<TMeta>
    processedEvents: readonly ProcessedCacheEvent[]
    touch: (queryId: string) => void
    excludeQueryId?: string
  }): AppliedEventEffect[] {
    if (processedEvents.length === 0) return []
    const context = this.#eventContext(service, touch)
    const isServerChange = (event: ProcessedCacheEvent) =>
      event.mode === 'server' && !isFetchedValue(event)
    const hasServerChange = processedEvents.some(isServerChange)
    return processedEvents.map(event => {
      const reconcileQueryIds = new Set<string>()
      const queryEffects = this.#telemetry.active
        ? new Map<string, 'merged' | 'reconcile'>()
        : undefined
      updateQueriesFromEvent(context, event, {
        excludeQueryId,
        // An authoritative change already refreshes every refetch-on-event
        // query. A projection in the same batch needn't defer a second read.
        refetch: event.mode === 'optimistic' ? !hasServerChange : isServerChange(event),
        record(id, effect) {
          if (effect === 'reconcile') reconcileQueryIds.add(id)
          queryEffects?.set(id, effect)
        },
      })
      return { event, reconcileQueryIds, ...(queryEffects ? { queryEffects } : {}) }
    })
  }

  #planRefresh(
    requests: RefreshPlan,
    queryId: string,
    cause?: TraceCause,
    change?: QueryChange,
  ): void {
    const planned = requests.get(queryId)
    const changes = planned ? planned.changes : []
    requests.set(queryId, {
      causes: cause ? this.#telemetry.merge(planned?.causes, [cause]) : planned?.causes,
      changes: change && changes?.concat(change),
    })
  }

  #publishEffects(
    effects: readonly AppliedEventEffect[],
    requests: RefreshPlan,
    beforeBatch?: PreviousRows,
  ): void {
    for (const effect of effects) {
      const { event, reconcileQueryIds } = effect
      const cause = event.cause ?? this.#telemetry.fallbackCause(event)
      if (cause) effect.cause = cause
      const deferred =
        event.mode === 'optimistic' &&
        this.#mutationExecutor.deferQueryIds(event.mutationLaneKey, reconcileQueryIds)
      if (!deferred) {
        for (const queryId of reconcileQueryIds) this.#planRefresh(requests, queryId, cause, event)
      }

      // Relational filters need projected dependency changes immediately so
      // they can recompute locally. Their listener distinguishes projections
      // from authoritative events and only the latter may trigger a refetch.
      const projectionSettled =
        event.mode === 'optimistic' &&
        !this.#mutationExecutor.deferProjection(event.mutationLaneKey, event)
      deliver(
        'processed-event',
        this.#processedEventListeners,
        event.mode === 'optimistic' && beforeBatch ? { ...event, beforeBatch } : event,
      )
      if (projectionSettled)
        deliver('projection-settlement', this.#projectionSettlementListeners, event)
    }

    for (const { event, cause, queryEffects } of effects) {
      if (!this.#telemetry.active) break
      this.#telemetry.emit({
        kind: 'cache:updated',
        ...(cause ? { traceId: cause.traceId } : {}),
        source: this.#cacheEventSource(event),
        serviceName: event.serviceName,
        type: event.type,
        itemId: event.itemId,
        item: event.item,
        previousItem: event.previousItem,
        queryEffects: [...(queryEffects ?? [])].map(([queryId, outcome]) => ({ queryId, outcome })),
      })
    }
  }

  #cacheEventSource(
    event: ProcessedCacheEvent,
  ): 'realtime' | 'mutation' | 'fetch' | 'optimistic' | 'devtools' {
    if (event.mode === 'optimistic') return 'optimistic'
    if (event.mode === 'local') return 'devtools'
    return event.source
  }

  #causeContext(kind: TraceCause['kind']): { causes?: TraceCause[] } {
    const cause = this.#telemetry.cause(kind)
    return cause ? { causes: [cause] } : {}
  }

  #flushEvents(): void {
    if (this.#flushingEvents || !this.#batch.size) return
    this.#flushingEvents = true
    try {
      while (this.#batch.size) {
        // Events emitted by listeners belong to the next atomic batch.
        const batch = this.#batch
        this.#batch = new Map()
        this.#commitBatch(batch)
      }
    } finally {
      this.#flushingEvents = false
    }
  }

  #commitBatch(batch: ReadonlyMap<string, ServiceBatch>): void {
    // Commit all services before a subscriber can read across a relationship.
    const touched = new Set<string>()
    const changes = Array.from(batch, ([serviceName, serviceBatch]) => {
      const { applied, invalidations } = serviceBatch
      const service = this.#ensureService(serviceName)
      const events = this.#applyEntityEvents(service, serviceName, serviceBatch, id =>
        touched.add(id),
      )
      // A removal carries the old row's timestamp. Apply it, but verify
      // whether a newer copy belongs to a subsequent lifetime of that ID.
      for (const event of events) {
        if (
          event.mode === 'server' &&
          event.source === 'realtime' &&
          event.type === 'removed' &&
          event.previousItem != null &&
          this.#adapter.isItemStale(event.previousItem, event.item)
        ) {
          invalidations.push({
            mode: 'invalidation',
            serviceName,
            itemId: event.itemId,
            ...(event.cause ? { cause: event.cause } : {}),
          })
        }
      }
      const effects = this.#updateQueriesForEvents({
        service,
        touch: id => touched.add(id),
        processedEvents: applied.length ? events.concat(applied) : events,
      })
      return { serviceName, effects, invalidations }
    })
    this.#notify(touched)

    // An invalidation and a changed row can both require the same page.
    const requests: RefreshPlan = new Map()
    const beforeBatch = this.#processedEventListeners.size ? rowsBeforeBatch(batch) : undefined
    for (const { serviceName, effects, invalidations } of changes) {
      this.#publishEffects(effects, requests, beforeBatch)
      this.#planInvalidations(serviceName, invalidations, requests)
    }
    this.#requestAll(requests)

    // Relation filters can still read other services until every listener ran.
    for (const { invalidations } of batch.values()) {
      for (const event of invalidations) deliver('invalidation', this.#invalidationListeners, event)
    }
    for (const { serviceName, effects } of changes) {
      this.#trimUnreferencedEntities(
        serviceName,
        effects.map(({ event }) => event.itemId),
      )
    }
  }

  #planInvalidations(
    serviceName: string,
    invalidations: readonly RealtimeInvalidation[],
    requests: RefreshPlan,
  ): void {
    if (!invalidations.length) return
    const service = this.#state.get(serviceName)
    if (!service) return
    for (const query of service.queries.values()) {
      if (queryPolicy(query.maintenance).realtimeStrategy === 'manual') continue
      for (const event of invalidations) {
        if (alreadySees(query, event)) continue
        if (
          event.itemId !== undefined &&
          query.desc.method === 'get' &&
          entityKey(query.desc.resourceId) !== event.itemId
        )
          continue
        if (event.itemId !== undefined)
          this.#mutationExecutor.rechecking(serviceName, event.itemId, query.queryId)
        this.#planRefresh(requests, query.queryId, event.cause, event)
      }
    }
  }

  /**
   * The reconciliation gate. Every EVENT-DRIVEN refetch (server-window /
   * server-authoritative queries reacting to realtime events, `realtime:
   * 'refetch'` queries, and the reconnect sweep) passes through here — manual
   * `refetch()`, first fetches, and SWR revalidation do not.
   *
   * Correctness contract: a reconciliation may be delayed and coalesced, never
   * dropped — the trailing refetch (or the drain-on-visible) always lands on
   * the latest server state after the last relevant event.
   *
   * - Hidden tab → defer: mark the query pending (truthful in `inspect()`) and
   *   reconcile once when the tab becomes visible. Local-exact merges are
   *   unaffected — only network reconciliation pauses.
   * - Cooldown: the first event in a window refetches immediately (leading
   *   edge — isolated changes stay as fast as today); further events within
   *   `reconcileCooldown` coalesce into one guaranteed trailing refetch.
   */
  #prepareReconcile(queryId: string, force: boolean): ReconcilePreparation {
    if (!this.#getQuery(queryId)) return { kind: 'missing' }
    if (!force && this.#seesEverything(queryId)) return { kind: 'local', changed: false }
    if (!force && this.#listenerCount(queryId) === 0) return { kind: 'inactive' }

    let preparation: ReconcilePreparation | undefined
    this.#transactOverService(queryId, (service, query) => {
      const answer = query && this.#localAnswer(query)
      if (answer) {
        preparation = {
          kind: 'local',
          changed: commitLocalAnswer(service, query, answer) === 'changed',
        }
      }
    })
    preparation ??= this.#prepareGet(queryId)
    return preparation ?? { kind: this.#connection.isHidden() ? 'hidden' : 'network' }
  }

  #prepareGet(queryId: string, manual = false): ReconcilePreparation | undefined {
    const query = this.#getQuery(queryId)
    if (!query || query.desc.method !== 'get') return undefined
    const serviceName = query.desc.serviceName
    const plan = planGetRefresh(
      query,
      this.#localReadContext,
      id => !!this.#executions.get(id)?.attempts,
    )
    if (plan.kind === 'fetch') return undefined
    if (plan.kind === 'confirmed') {
      this.#sync.recordAnswer(serviceName, queryId, plan.at)
      return { kind: 'local', changed: false }
    }
    let waiting = this.#waitingGets.get(serviceName)
    if (!waiting) this.#waitingGets.set(serviceName, (waiting = new Map()))
    waiting.set(queryId, { manual: manual || waiting.get(queryId)?.manual === true })
    return { kind: 'wait' }
  }

  /** A request on the service ended: gets that waited on it look again. */
  #requestWaitingGets(serviceName: string): void {
    const waiting = this.#waitingGets.get(serviceName)
    if (!waiting) return
    this.#waitingGets.delete(serviceName)
    for (const [queryId, { manual }] of waiting) {
      if (manual) this.#refetchGet(queryId)
      else this.#reconciliation.request(queryId)
    }
  }

  /** A get the user asked to refetch with its service: never held by a cooldown or a hidden tab. */
  #refetchGet(queryId: string): void {
    const prepared = this.#prepareGet(queryId, true)
    if (prepared === undefined) this.refetch(queryId)
    else if (prepared.kind === 'wait') this.#reconciliation.markPending(queryId)
    else this.#reconciliation.forget(queryId)
  }

  /** A get of a row the client created, which the server could not answer yet. */
  #localAnswer(query: Query<unknown, TMeta, unknown>): LocalAnswer<TMeta> | null {
    if (query.state.status === 'loading') return null
    return readLocal(query, this.#localReadContext)
  }

  /** Date every invalidation before planning a fetch that could satisfy a waiting get. */
  #requestAll(requests: RefreshPlan): void {
    if (!requests.size) return
    for (const [queryId, { changes }] of requests) this.#require(queryId, changes)
    const isGet = (id: string) => Number(this.#getQuery(id)?.desc.method === 'get')
    const ordered = [...requests].sort(([a], [b]) => isGet(a) - isGet(b))
    for (const [queryId, { causes }] of ordered)
      this.#reconciliation.request(queryId, causes ? { causes } : {})
  }

  #emitReconcileDecision(
    queryId: string,
    decision: 'fetch-now' | 'coalesced' | 'deferred-hidden' | 'inactive',
    causes: readonly TraceCause[] | undefined,
  ): void {
    const serviceName = this.#executions.get(queryId)?.serviceName
    if (serviceName !== undefined) {
      this.#telemetry.emit({
        kind: 'reconcile:decision',
        queryId,
        serviceName,
        decision,
        ...(causes ? { causes } : {}),
      })
    }
  }

  #emitReconcileStarted(queryId: string, causes: readonly TraceCause[] | undefined): void {
    const serviceName = this.#executions.get(queryId)?.serviceName
    if (serviceName !== undefined) {
      this.#telemetry.emit({
        kind: 'reconcile:started',
        queryId,
        serviceName,
        ...(causes ? { causes } : {}),
      })
    }
  }

  /**
   * Manually refetch cached queries — the escape hatch for changes figbird cannot
   * observe: custom methods on services without realtime events, out-of-band writes,
   * eventless integrations. Scoped to one service, or the whole store when called
   * with no argument.
   *
   * Manual intent is never gated: active queries refetch immediately (no reconcile
   * cooldown, no hidden-tab deferral); inactive cached queries are marked pending so
   * their next subscriber refetches.
   */
  refetchQueries(serviceName?: string): void {
    for (const [name, service] of this.getState()) {
      if (serviceName !== undefined && name !== serviceName) continue
      this.#invalidateService(name)
      const active: Query<unknown, TMeta, unknown>[] = []
      for (const query of service.queries.values()) {
        if (query.config.skip) continue
        if (this.#listenerCount(query.queryId) > 0) {
          active.push(query)
        } else {
          this.#owe(query.queryId)
        }
      }
      // Finds first: a get whose row one of them brings back needs no request.
      for (const query of active) {
        if (query.desc.method === 'find') this.refetch(query.queryId)
      }
      for (const query of active) {
        if (query.desc.method === 'find') continue
        this.#refetchGet(query.queryId)
      }
    }
    // A scoped refresh can change a filter on another service without
    // publishing a shared row. A global refresh already covers those queries.
    if (serviceName !== undefined)
      deliver('invalidation', this.#invalidationListeners, { mode: 'service', serviceName })
  }

  #ensureService(serviceName: string): ServiceState<TMeta> {
    let service = this.#state.get(serviceName)
    if (!service) {
      service = createServiceState(this.#getIdReader(serviceName))
      if (!this.#disposed) this.#state.set(serviceName, service)
    }
    return service
  }

  /**
   * Id read for event and fetch paths, where a missing id means data figbird can't
   * track — warn so the integration bug is visible. Presence checks use #peekId.
   */
  #getIdWarn(serviceName: string, item: unknown): string | number | undefined {
    const id = this.#adapter.getId(item)
    if (id === undefined && !this.#warnedMissingIdServices.has(serviceName)) {
      this.#warnedMissingIdServices.add(serviceName)
      console.warn(`An item has been received without any ID from "${serviceName}"`, item)
    }
    return id
  }

  #getIdReader(serviceName: string): (item: unknown) => ItemId | undefined {
    return item => this.#getIdWarn(serviceName, item)
  }

  /** Warn-free id read — presence checks on payloads that may lack ids. */
  #peekId(item: unknown): string | number | undefined {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined
    return this.#adapter.getId(item)
  }

  // State management
  #serviceFor(queryId: string): ServiceState<TMeta> | undefined {
    const name = this.#executions.get(queryId)?.serviceName
    return name ? this.#state.get(name) : undefined
  }

  #getQuery(queryId: string): Query<unknown, TMeta> | undefined {
    return this.#serviceFor(queryId)?.queries.get(queryId)
  }

  /** Notify listeners of the touched queries synchronously, then global listeners. */
  #notify(queryIds: Set<string>): void {
    if (queryIds.size === 0) return
    for (const queryId of queryIds) {
      const listeners = this.#executions.get(queryId)?.listeners
      const state = this.getQueryState(queryId)
      if (listeners && state) deliver('query', listeners, state)
    }
    deliver('global', this.#globalListeners, this.getState())
  }

  /**
   * Invoke listeners on the next microtask instead of synchronously, coalescing
   * repeated schedules. Used for transitions that can happen while React is
   * rendering: subscribing to a query can start a fetch synchronously (including
   * from `suspensePromise()` during render), and the resulting isFetching
   * transition must not fire other components' `onStoreChange` mid-render —
   * React warns with "Cannot update a component while rendering a different
   * component". Listeners read the *current* state when invoked, so deferring
   * never delivers a stale snapshot.
   */
  #scheduleDeferredNotify(queryIds: Set<string>): void {
    if (this.#deferredNotifyQueryIds) {
      for (const queryId of queryIds) {
        this.#deferredNotifyQueryIds.add(queryId)
      }
      return
    }
    this.#deferredNotifyQueryIds = new Set(queryIds)
    queueMicrotask(() => {
      const ids = this.#deferredNotifyQueryIds
      this.#deferredNotifyQueryIds = null
      if (!ids || ids.size === 0) return
      this.#notify(ids)
    })
  }

  /**
   * Run `fn` over a query's service state, collecting touched query ids. Transactions
   * never notify — notification is an explicit follow-up at the call site
   * (`#notify` for synchronous delivery, `#scheduleDeferredNotify` for render-safe
   * deferral), so the policy is readable where it applies.
   */
  #transactOverService(
    queryId: string,
    fn: (service: ServiceState<TMeta>, query?: Query<unknown, TMeta, unknown>) => void,
  ): Set<string> {
    const serviceName = this.#executions.get(queryId)?.serviceName
    if (!serviceName || this.#disposed) return new Set()
    const service = this.#ensureService(serviceName)
    fn(service, service.queries.get(queryId))
    return new Set([queryId])
  }

  #vacuum({ queryId }: { queryId: string }): void {
    const serviceName = this.#executions.get(queryId)?.serviceName
    this.#retention.cancel(queryId)
    this.#executions.get(queryId)?.cancelRetry?.()
    this.#reconciliation.forget(queryId)
    let removed = false
    this.#transactOverService(queryId, (service, query) => {
      if (query) {
        removed = true
        deleteQuery(service, queryId)
      }
    })
    if (serviceName !== undefined) this.#sync.forgetQuery(serviceName, queryId)
    this.#executions.delete(queryId)
    if (serviceName) this.#pruneService(serviceName)
    if (removed) deliver('global', this.#globalListeners, this.getState())
  }

  #pruneService(serviceName: string): void {
    const service = this.#state.get(serviceName)
    if (this.#dependencyOwners.has(serviceName)) return
    if (service) {
      const journaled = this.#fetchEventJournal.journaledItemIds(serviceName)
      const spared: EntityKey[] = []
      const replica = replicaOf(service)
      for (const [key, base] of replica.bases) {
        if (this.#isUnreferenced(service, serviceName, key)) {
          // A confirmed create can return a version before any list holds its ID.
          // Keep that evidence in the bounded pool while reads can verify it.
          if (journaled.has(key) || (service.queries.size > 0 && base.ordering !== undefined))
            spared.push(key)
          else replica.forget(key)
        }
      }
      service.droppedEntityIds?.clear()
      if (spared.length > 0) this.#trimUnreferencedEntities(serviceName, spared)
      if (service.queries.size > 0 || service.entities.size > 0 || replica.bases.size > 0) return
      this.#state.delete(serviceName)
      this.#sync.deleteService(serviceName)
    }
    this.#unreferencedEntities.delete(serviceName)
    this.#realtime.get(serviceName)?.()
    this.#realtime.delete(serviceName)
  }

  /**
   * The per-batch counterpart of #pruneService: of the rows a realtime batch touched
   * that no query references, keep the most recently touched
   * MAX_RETAINED_UNREFERENCED_ENTITIES and drop the rest, visiting only the touched
   * keys and the evicted ones. Rows with events journaled for an in-flight fetch stay
   * until it settles — its response rebases them over the cached entity.
   */
  #trimUnreferencedEntities(serviceName: string, touched: readonly EntityKey[] = []): void {
    const service = this.#state.get(serviceName)
    if (!service) {
      this.#unreferencedEntities.delete(serviceName)
      return
    }
    let keys = this.#unreferencedEntities.get(serviceName)
    const record = (key: EntityKey) => {
      if (!this.#isUnreferenced(service, serviceName, key)) return
      keys ??= new Set()
      // Re-insert so iteration order stays oldest touch first.
      keys.delete(key)
      keys.add(key)
    }
    for (const key of touched) record(key)
    if (service.droppedEntityIds && service.droppedEntityIds.size > 0) {
      for (const key of service.droppedEntityIds) record(key)
      service.droppedEntityIds.clear()
    }
    if (!keys) return
    this.#unreferencedEntities.set(serviceName, keys)
    if (keys.size <= MAX_RETAINED_UNREFERENCED_ENTITIES) return

    const journaled = this.#fetchEventJournal.journaledItemIds(serviceName)
    for (const key of keys) {
      if (keys.size <= MAX_RETAINED_UNREFERENCED_ENTITIES) break
      if (journaled.has(key)) continue
      keys.delete(key)
      if (this.#isUnreferenced(service, serviceName, key)) replicaOf(service).forget(key)
    }
  }

  /**
   * Count a moment the whole service may have missed changes: no query's rows seed
   * another read until it is synced again, and rows no query holds, which nothing will refetch, leave the cache.
   */
  #invalidateService(serviceName: string): void {
    // A notification received before the gap must not run after the answer
    // that repairs it. Drain the batch before taking the new sync stamp.
    if (this.#batch.has(serviceName)) this.#flushEvents()
    const service = this.#state.get(serviceName)
    if (!service) return
    this.#sync.invalidateService(serviceName)
    const replica = replicaOf(service)
    replica.invalidate()
    const journaled = this.#fetchEventJournal.journaledItemIds(serviceName)
    for (const key of replica.bases.keys()) {
      if (this.#isUnreferenced(service, serviceName, key) && !journaled.has(key)) {
        replica.forget(key)
      }
    }
    this.#unreferencedEntities.delete(serviceName)
  }

  #isUnreferenced(service: ServiceState<TMeta>, serviceName: string, key: EntityKey): boolean {
    return (
      (replicaOf(service).bases.has(key) || service.entities.has(key)) &&
      !service.itemQueryIndex.has(key) &&
      !this.#mutationExecutor.hasPending(serviceName, key)
    )
  }

  // Internal helpers
  /**
   * The per-query matcher (including relational filters) handles the
   * remaining fields when present. Otherwise use the adapter matcher.
   */
  #resolveMatcher(
    serviceName: string,
    config: QueryConfig<unknown, unknown>,
    filters: Record<string, unknown> | undefined,
  ): QueryMaintenance['matches'] {
    return config.matcher
      ? config.matcher(filters)
      : this.#adapter.matcher(filters as TQuery | undefined, undefined, { serviceName })
  }

  #addListener<T>(
    queryId: string,
    fn: (state: QueryState<T, TMeta>) => void,
    holdsRetry?: () => boolean,
  ): () => void {
    const execution = this.#executions.get(queryId)
    if (!execution) return () => {}
    const listener = fn as (state: QueryState<unknown, TMeta>) => void
    execution.listeners.add(listener)
    if (holdsRetry) execution.retryHolds.set(listener, holdsRetry)
    return () => {
      execution.listeners.delete(listener)
      execution.retryHolds.delete(listener)
    }
  }

  #listenerCount(queryId: string): number {
    return this.#executions.get(queryId)?.listeners.size ?? 0
  }
}

function subscribe<T>(listeners: Set<(value: T) => void>, fn: (value: T) => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

function deliver<T>(
  kind: 'query' | 'global' | 'processed-event' | 'invalidation' | 'projection-settlement',
  listeners: ReadonlySet<(value: T) => void>,
  value: T,
): void {
  for (const listener of listeners) {
    try {
      listener(value)
    } catch (error) {
      try {
        console.error(`figbird: ${kind} listener threw`, error)
      } catch {
        // A broken error reporter must not abort the batch either.
      }
    }
  }
}
