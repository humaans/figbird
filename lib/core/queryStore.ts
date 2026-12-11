import { systemClock, type Clock, type ClockTimer } from './clock.js'
import { replicaOf } from './entityReplica.js'
import { compileQueryMaintenance, queryPolicy } from './queryMaintenance.js'
import { applyFetchCommit, buildFetchCommit, type StoreResponse } from './fetchCommit.js'
import { queryPage, EMPTY_PAGE, type QueryPage } from '../adapters/queryPage.js'
import { ReconcileScheduler, type ReconcilePreparation } from './reconcileScheduler.js'
import { commitQuery, deleteQuery } from './queryRows.js'
import { QueryRetention } from './queryRetention.js'
import { locallySupportedOperators, type Adapter } from '../adapters/adapter.js'
import { isEphemeralQuery } from './queryIdentity.js'
import { type FigbirdEventEmitter, type TraceCause } from './events.js'
import { QueryTelemetry } from './queryTelemetry.js'
import type { MutationActivity } from './mutationTracker.js'
import { MutationExecutor } from './mutationExecutor.js'
import { type RegisteredMutation, type ScheduledMutationControl } from './mutationQueue.js'
import { FetchEventJournal, planFetchRebase } from './fetchRebase.js'
import { CoverageLedger, type DroppedSliceCommit } from './coverageLedger.js'
import {
  commitLocalAnswer,
  hasCoveredFindSource,
  planReconcile,
  readLocal,
  reapplyCoveredFind,
  seedFromCache,
  type LocalReadContext,
  type ReconcilePlan,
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
import { ABSENT, type ProjectionChange } from './mutationLanes.js'
import type { ForeignKey } from './schema.js'
import {
  applyEventsToService,
  applyVisibleEventToQuery,
  createServiceState,
  groupEventsByService,
  isLocallyMaintainedAllQuery,
  replayFetchedQueryFromEvents,
  reapplyQueryFromEntities,
  updateQueriesFromEvents,
  type QueryMembershipScope,
} from './windowMaintenance.js'
import {
  entityKey,
  queryOfParams,
  type EntityKey,
  type Event,
  type ItemId,
  type MatchResult,
  type MutationDescriptor,
  type ProcessedProjectionEvent,
  type ProcessedCacheEvent,
  type Query,
  type QueryConfig,
  type QueryDescriptor,
  type QueryExecutionOptions,
  type QueryState,
  type QueuedEvent,
  type RealtimeInvalidation,
  type ServiceState,
} from './queryTypes.js'
import { defaultRetryDelay } from './retryDelay.js'
import { normalizeError } from './errors.js'
import { BoundaryFailures } from './renderReadLease.js'
import { isWithinStaleTime } from './staleTime.js'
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

function isIdOnlyRealtimePayload(item: unknown, itemId: ItemId | undefined): boolean {
  return (
    itemId !== undefined &&
    typeof item === 'object' &&
    item !== null &&
    !Array.isArray(item) &&
    Object.keys(item).length === 1
  )
}

type QueuedStoreEvent = QueuedEvent | RealtimeInvalidation

interface AppliedEventEffect {
  event: ProcessedCacheEvent
  reconcileQueryIds: Set<string>
  queryEffects?: Map<string, 'merged' | 'reconcile'>
}

interface PublishedEventEffects {
  reconcileQueryIds: Set<string>
  reconcileCauses: Map<string, TraceCause[]>
}

interface QueryExecution<TMeta> extends FetchExecution {
  readonly serviceName: string
  readonly listeners: Set<(state: QueryState<unknown, TMeta>) => void>
  /** Listeners that may stop holding an unbounded retry chain; see `holdsRetry`. */
  readonly retryHolds: Map<(state: QueryState<unknown, TMeta>) => void, () => boolean>
  fetchedRevision: number
}

type LaneAuthoritativeAcceptance =
  | { handled: false }
  | { handled: true; projection: ProjectionChange | null }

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
  #invalidationListeners: Set<(event: RealtimeInvalidation) => void> = new Set()
  #projectionSettlementListeners: Set<(event: ProcessedProjectionEvent) => void> = new Set()

  #state: Map<string, ServiceState<TMeta>> = new Map()
  #executions = new Map<string, QueryExecution<TMeta>>()
  /** Standalone completeness ledger (slices, clocks, and waiter wakeup queues). */
  readonly #coverage = new CoverageLedger()
  #nextQueryGeneration = 1
  #fetchRevision = 0

  #fetchEventJournal = new FetchEventJournal()

  // Scheduling owns pending work; query snapshots retain its diagnostic pending flag.
  #reconciliation: ReconcileScheduler
  #staleTime: number

  #defaultSort: Record<string, number> | undefined
  #compare: ValueComparator
  #warnedMissingIdServices: Set<string> = new Set()

  #eventQueue: QueuedStoreEvent[] = []
  // Lane bases already contain these acknowledgements; only query publication remains.
  #appliedEventQueue: ProcessedCacheEvent[] = []
  #eventBatchProcessingTimer: ClockTimer | null = null
  #eventBatchInterval: number | undefined = 100
  #processingEventQueue = false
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
    /** @internal Deterministic policy time for tests. */
    clock?: Clock
  }) {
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
        getEntity: (serviceName, id) => this.#getSyncedEntity(serviceName, id),
        ingest: (serviceName, event, cause) => this.#processEvent(serviceName, event, cause),
        project: (change, immediate, cause) => this.#applyProjection(change, immediate, cause),
        settle: (settlement, publishAuthoritative, cause) => {
          // Acknowledgements protect in-flight fetches even when an overlay hides them.
          const auth = settlement.authoritativeEvent
          if (auth) this.#fetchEventJournal.record([auth])
          const syncedUpdate = auth ? { type: auth.type, item: auth.item } : undefined
          const projected = this.#applyProjection(settlement.projection, false, cause, syncedUpdate)
          if (!projected) {
            this.#syncReplicaFromLane(
              settlement.projection.lane.serviceName,
              entityKey(settlement.projection.lane.id),
              settlement.projection.hasOptimistic,
              syncedUpdate,
            )
            if (!settlement.alreadyProjected && auth && publishAuthoritative) {
              this.#appliedEventQueue.push(auth)
            }
          }
        },
        flush: () => this.#processQueuedEvents(),
        release: effects => {
          if (effects.projection) this.#emitProjectionSettlement(effects.projection)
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
        getExecution: queryId => this.#executions.get(queryId),
        getQuery: queryId => this.#getQuery(queryId),
        getService: serviceName => this.#state.get(serviceName),
        hasRetryOwner: (queryId, unbounded) => this.#hasRetryOwner(queryId, unbounded),
        causeContext: kind => this.#causeContext(kind),
        readLocal: (query, reason) =>
          readLocal(query, this.#localReadContext, {
            allowOwnSlice:
              reason !== 'manual' &&
              !this.#coverage.isAtOwnSliceSync(query.desc.serviceName, query.queryId),
          }),
        syncSeq: serviceName => this.#coverage.seq(serviceName),
        stampRequest: serviceName => {
          const service = this.#state.get(serviceName)
          return service ? replicaOf(service).stamp() : 0
        },
        beginInFlight: (serviceName, queryId, startedAt) =>
          this.#coverage.beginInFlight(serviceName, queryId, startedAt),
        markFetching: queryId => this.#fetching({ queryId }),
        commitResponse: input => {
          const serviceName = this.#executions.get(input.queryId)?.serviceName
          // An answer older than the one the query already holds never replaces it.
          if (
            input.source === 'server' &&
            serviceName !== undefined &&
            this.#coverage.isResponseSuperseded(serviceName, input.queryId, input.syncedAt)
          ) {
            this.#discardFetchedResponse(input.queryId)
          } else {
            this.#fetched(input)
          }
        },
        discardResponse: queryId => this.#discardFetchedResponse(queryId),
        markFailed: (queryId, error) => this.#fetchFailed({ queryId, error }),
        attemptFailed: queryId => {
          const serviceName = this.#executions.get(queryId)?.serviceName
          if (serviceName !== undefined) {
            this.#wakeWaiters(this.#coverage.endInFlight(serviceName, queryId))
          }
        },
        afterFetchAttempt: serviceName => {
          const service = this.#state.get(serviceName)
          if (service && service.queries.size === 0) {
            this.#pruneService(serviceName)
          }
          this.#trimUnreferencedEntities(serviceName)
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
    if (this.#eventBatchProcessingTimer) this.#eventBatchProcessingTimer.cancel()
    for (const execution of this.#executions.values()) execution.cancelRetry?.()
    this.#state.clear()
    this.#executions.clear()
    this.#coverage.clear()
    this.#dependencyOwners.clear()
    this.#unreferencedEntities.clear()
    this.#eventQueue = []
    this.#appliedEventQueue = []
    this.#globalListeners.clear()
    this.#processedEventListeners.clear()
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
    const queryEffects = this.#telemetry.active
      ? new Map<string, 'merged' | 'reconcile'>()
      : undefined
    const event: ProcessedCacheEvent = {
      mode: 'local',
      ...(cause === undefined ? {} : { cause }),
      serviceName,
      type: 'patched',
      item,
      previousItem,
      itemId: key,
    }
    const touched = this.#transactOverServiceByName(serviceName, (current, touch) => {
      replicaOf(current).editLocal(key, item)
      this.#coverage.refreshSliceFromEntities(serviceName, key, current.entities.get(key))
      const getId = this.#getIdReader(serviceName)
      for (const queryId of current.queries.keys()) {
        const result = reapplyQueryFromEntities({
          service: current,
          queryId,
          touch,
          getId,
          itemAdded: meta => this.#adapter.itemAdded(meta),
          itemRemoved: meta => this.#adapter.itemRemoved(meta),
        })
        if (result === 'applied') {
          queryEffects?.set(queryId, 'merged')
          continue
        }
        if (
          applyVisibleEventToQuery({
            service: current,
            queryId,
            event,
            touch,
            getId,
            itemRemoved: meta => this.#adapter.itemRemoved(meta),
          })
        ) {
          queryEffects?.set(queryId, 'merged')
        }
      }
    })
    if (touched.size > 0) this.#notify(touched)
    else this.#invokeGlobalListeners()
    // Let relational queries recompute filters and assembled values from the edit.
    // Consumers distinguish this source from authoritative server events, so this
    // remains a purely local operation and never schedules a reconciliation fetch.
    this.#emitProcessedEvent(event)
    this.#telemetry.emit({
      kind: 'cache:updated',
      ...(traceId === undefined ? {} : { traceId }),
      source: 'devtools',
      serviceName,
      type: 'patched',
      itemId,
      item,
      previousItem,
      queryEffects: [...(queryEffects ?? [])].map(([queryId, outcome]) => ({ queryId, outcome })),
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
      const maintenance = compileQueryMaintenance({
        desc,
        config: storedConfig,
        defaultSort: this.#defaultSort,
        compare: this.#compare,
        localOperators: locallySupportedOperators(this.#adapter, desc.serviceName),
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
        const committed = service.queries.get(queryId)
        if (committed) {
          this.#coverage.recordSeed(committed, {
            ...(cached?.syncedAt === undefined ? {} : { syncedAt: cached.syncedAt }),
            ...(cached?.fetchedAt === undefined ? {} : { fetchedAt: cached.fetchedAt }),
            ...(cached?.sliceKey === undefined ? {} : { sliceKey: cached.sliceKey }),
          })
        }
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
    return this.#addGlobalListener(fn)
  }

  /**
   * Subscribe to realtime events after they've been applied to the entity cache.
   * Used internally for relational-filter invalidation; each event carries the
   * previous entity so listeners can detect which fields changed.
   */
  subscribeToProcessedEvents(fn: (event: ProcessedCacheEvent) => void): () => void {
    this.#processedEventListeners.add(fn)
    return () => {
      this.#processedEventListeners.delete(fn)
    }
  }

  /** Subscribe to realtime notifications that deliberately bypassed the entity cache. */
  subscribeToRealtimeInvalidations(fn: (event: RealtimeInvalidation) => void): () => void {
    this.#invalidationListeners.add(fn)
    return () => {
      this.#invalidationListeners.delete(fn)
    }
  }

  /** Subscribe to cumulative optimistic transitions after their record lane drains. */
  subscribeToProjectionSettlements(fn: (event: ProcessedProjectionEvent) => void): () => void {
    this.#projectionSettlementListeners.add(fn)
    return () => {
      this.#projectionSettlementListeners.delete(fn)
    }
  }

  /** Re-evaluate one cached query after projected relational dependencies changed. */
  reapplyQuery(queryId: string, mutationLaneKeys: ReadonlySet<string>): void {
    const serviceName = this.#executions.get(queryId)?.serviceName
    if (!serviceName) return
    const reapply = { result: 'ignored' as 'applied' | 'reconcile' | 'ignored' }
    const modified = this.#transactOverServiceByName(serviceName, (service, touch) => {
      reapply.result = reapplyQueryFromEntities({
        service,
        queryId,
        touch,
        getId: this.#getIdReader(serviceName),
        itemAdded: meta => this.#adapter.itemAdded(meta),
        itemRemoved: meta => this.#adapter.itemRemoved(meta),
      })
    })
    for (const modifiedQueryId of modified) this.#invokeListeners(modifiedQueryId)
    if (modified.size > 0) this.#invokeGlobalListeners()
    if (reapply.result !== 'reconcile') return

    let deferred = false
    for (const laneKey of mutationLaneKeys) {
      deferred = this.#mutationExecutor.deferQueryIds(laneKey, [queryId]) || deferred
    }
    if (!deferred) this.reconcile(queryId)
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
      // An owed read that a slice now refetching will answer waits for it.
      if (this.#reconciliation.isPending(queryId)) {
        const plan = this.#planWait(q)
        if (plan?.kind === 'wait') {
          this.#coverage.addWaiter(q.desc.serviceName, plan.sliceKey, queryId)
          return
        }
      }
      // A pending reconcile can coincide with an in-flight fetch (reconnect jitter,
      // hidden tab); #dispatch makes it that fetch's follow-up.
      this.#dispatch(queryId, context)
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

    this.#dispatch(queryId, fetchContext)
  }

  #dispatch(queryId: string, context: FetchContext): void {
    this.#fetchRunner.dispatch(queryId, context)
  }

  /** Route an event-driven refetch through cooldown and visibility handling. @internal */
  reconcile(queryId: string): void {
    this.#require(queryId)
    this.#reconciliation.request(queryId)
  }

  /** Replace/remove a row already visible in one query without changing membership. @internal */
  applyVisibleEvent(queryId: string, event: ProcessedCacheEvent): void {
    const serviceName = this.#executions.get(queryId)?.serviceName
    if (!serviceName) return
    const getId = this.#getIdReader(serviceName)
    const touched = this.#transactOverServiceByName(serviceName, (service, touch) => {
      applyVisibleEventToQuery({
        service,
        queryId,
        event,
        touch,
        getId,
        itemRemoved: meta => this.#adapter.itemRemoved(meta),
      })
    })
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
    change: ProjectionChange,
    immediate: boolean,
    cause?: TraceCause,
    syncedUpdate?: { type: Event['type']; item: unknown },
  ): boolean {
    if (this.#disposed) return false
    const event = this.#queuedProjectionEvent(change, cause, syncedUpdate)
    if (!event) return false
    this.#eventQueue.push(event)
    if (immediate) this.#processQueuedEvents()
    return true
  }

  /** Commit a confirmed server update and/or clear a retired overlay when visible data didn't change. */
  #syncReplicaFromLane(
    serviceName: string,
    key: EntityKey,
    hasOptimistic: boolean,
    syncedUpdate?: { type: Event['type']; item: unknown },
  ): void {
    if (this.#disposed) return
    if (!syncedUpdate && hasOptimistic) return
    this.#transactOverServiceByName(serviceName, service => {
      const replica = replicaOf(service)
      if (syncedUpdate) {
        if (syncedUpdate.type === 'removed') replica.deleteSynced(key)
        else replica.writeSynced(key, syncedUpdate.item)
      }
      if (!hasOptimistic && replica.hasOverlay(key)) {
        replica.setOverlay(key, null)
      }
    })
  }

  #projectionEvent(change: ProjectionChange): Event | null {
    const { previous, next } = change
    if (previous === ABSENT && next === ABSENT) return null
    if (previous === ABSENT || change.membershipOnly) {
      return { type: 'created', item: next }
    }
    if (next === ABSENT) return { type: 'removed', item: previous }
    return previous === next ? null : { type: 'patched', item: next }
  }

  // Query lifecycle
  #hasRetryOwner(queryId: string, unbounded: boolean): boolean {
    const execution = this.#executions.get(queryId)
    if (!execution) return false
    for (const listener of execution.listeners) {
      if (!unbounded || (execution.retryHolds.get(listener)?.() ?? true)) return true
    }
    // A materialized root keeps a finite chain going for later readers; an unbounded one
    // needs someone using it now.
    return !unbounded && this.#state.get(execution.serviceName)?.materialized?.queryId === queryId
  }

  #takeFollowupFetchContext(queryId: string): FetchContext {
    return this.#fetchRunner.takeFollowupContext(queryId)
  }

  readonly #localReadContext: LocalReadContext<TMeta> = {
    coverage: this.#coverage,
    service: serviceName => this.#state.get(serviceName),
    inFlightSyncedAt: queryId => {
      const execution = this.#executions.get(queryId)
      // A queued follow-up is sent after now, so its answer is current as of now.
      if (execution?.attemptSyncedAt !== undefined && execution.followup) return Infinity
      return execution?.attemptSyncedAt
    },
    hasOptimisticCreate: (serviceName, id) =>
      this.#mutationExecutor.hasOptimisticCreate(serviceName, id),
    isIdField: (serviceName, field) => this.#adapter.isIdField?.(serviceName, field) ?? false,
    now: () => this.#clock.now(),
    findMeta: window => this.#adapter.findMeta(window),
  }

  /**
   * @internal
   * Check the invariant that ties lists to coverage: a settled, synced `.all()` list
   * holds exactly the rows its trusted coverage record holds. Returns a line per list
   * that breaks it. For tests and debugging; the fuzz tests call it at every step.
   */
  checkCoverage(): string[] {
    const broken: string[] = []
    for (const [serviceName, service] of this.#state) {
      for (const slice of this.#coverage.trustedSlices(serviceName)) {
        const covered = new Set<EntityKey>()
        for (const id of slice.rowIds) {
          const row = service.entities.get(id)
          if (row !== undefined && slice.matches(row) === true) covered.add(id)
        }
        for (const ownerId of slice.owners) {
          const owner = service.queries.get(ownerId)
          if (
            !owner ||
            owner.state.status !== 'success' ||
            owner.state.isFetching ||
            !this.#coverage.isQuerySynced(serviceName, ownerId)
          ) {
            continue
          }
          const shown = new Set(owner.rows.ids)
          const missing = [...covered].filter(id => !shown.has(id))
          const extra = owner.rows.ids.filter(id => !covered.has(id))
          if (missing.length > 0 || extra.length > 0) {
            broken.push(`${ownerId}: missing [${missing.join()}], extra [${extra.join()}]`)
          }
        }
      }
    }
    return broken
  }

  /** Record that a query's rows may have stopped matching the server, to reconcile later. */
  #owe(queryId: string): void {
    this.#require(queryId)
    this.#reconciliation.markPending(queryId)
  }

  /**
   * Count a moment a query's rows (and its coverage slice, if any) may have
   * stopped matching the server.
   */
  #require(queryId: string): void {
    const serviceName = this.#executions.get(queryId)?.serviceName
    if (serviceName === undefined || !this.#state.has(serviceName)) return
    this.#coverage.requireQuery(serviceName, queryId)
  }

  /**
   * After a slice commits from the server, revalidate holders of rows it dropped
   * and re-project every covered find from its trusted slice.
   */
  #followRefetchedSlice(
    service: ServiceState<TMeta>,
    sourceId: string,
    sliceCommit: DroppedSliceCommit | null,
    touch: (queryId: string) => void,
    revalidateQueryIds: Set<string>,
  ): void {
    if (!sliceCommit) return
    const fetched = service.queries.get(sourceId)
    if (!fetched || fetched.state.error !== null) return
    const serviceName = fetched.desc.serviceName
    const { droppedIds, previousSyncedAt, trustedFrom } = sliceCommit
    const journaled = this.#fetchEventJournal.journaledItemIds(serviceName)
    const mayDelete = !this.#dependencyOwners.has(serviceName)

    for (const id of droppedIds) {
      const holderIds = service.itemQueryIndex.get(id)
      if (!holderIds?.size) {
        if (mayDelete && this.#isUnreferenced(service, serviceName, id) && !journaled.has(id)) {
          replicaOf(service).deleteSynced(id)
        }
        continue
      }
      for (const holderId of holderIds) {
        // An owner of the slice that just committed is recomputed from it below,
        // unless an older response left the slice still owing a refetch.
        if (
          sliceCommit.slice.owners.has(holderId) &&
          this.#coverage.isSliceTrusted(serviceName, sliceCommit.slice)
        ) {
          continue
        }
        const holder = service.queries.get(holderId)
        // If the row changed during missed events (reconnect / refetch(service)),
        // a holder whose own (or slice's) request went out since then already asks for it.
        if (
          trustedFrom > 0 &&
          previousSyncedAt !== undefined &&
          previousSyncedAt < trustedFrom &&
          this.#coverage.hasInFlightSince(
            serviceName,
            holderId,
            trustedFrom,
            this.#localReadContext.inFlightSyncedAt,
          )
        ) {
          continue
        }
        if (holder?.state.status === 'success' && queryPolicy(holder.maintenance).mergeEvents) {
          this.#require(holderId)
          revalidateQueryIds.add(holderId)
        }
      }
    }

    const slices = this.#coverage.trustedSlices(serviceName)
    if (slices.length === 0) return
    for (const query of service.queries.values()) {
      if (query.queryId === sourceId || !this.#coverage.canReapply(query)) continue
      if (!hasCoveredFindSource(query, this.#localReadContext, slices)) continue
      const result = reapplyCoveredFind(service, query, this.#localReadContext, slices)
      if (result === 'unavailable') revalidateQueryIds.add(query.queryId)
      if (result === 'changed') touch(query.queryId)
    }
  }

  /**
   * The server contradicted a filter, so its slice covers nothing. Every list that
   * shares the filter stops owning the slice and asks the server, as does every read
   * that was answered from it. Returns the reads that were waiting on the slice.
   */
  #dissolveSlice(
    service: ServiceState<TMeta>,
    source: Query<unknown, TMeta>,
    revalidateQueryIds: Set<string>,
  ): string[] {
    const serviceName = source.desc.serviceName
    const slice = this.#coverage.sliceOf(serviceName, source.queryId)
    if (!slice) return []
    const waiters: string[] = []
    for (const query of [...service.queries.values()]) {
      if (query.queryId === source.queryId) continue
      const isOwner = slice.owners.has(query.queryId)
      if (isOwner) {
        commitQuery(service, { ...query, serverDecided: true })
        waiters.push(...this.#coverage.leaveSlice(serviceName, query.queryId))
      } else if (
        !this.#coverage.canReapply(query) ||
        !hasCoveredFindSource(query, this.#localReadContext, [slice])
      ) {
        continue
      }
      this.#require(query.queryId)
      revalidateQueryIds.add(query.queryId)
    }
    return waiters
  }

  /** Re-plan reads that were waiting on a slice's now-settled request. */
  #wakeWaiters(waiters: readonly string[]): void {
    // What a waiter owes was counted when it started waiting.
    for (const queryId of waiters) {
      if (this.#reconciliation.isOwed(queryId)) this.#reconciliation.request(queryId)
    }
  }

  #fetching({ queryId }: { queryId: string }): void {
    this.#reconciliation.settle(queryId)
    const execution = this.#executions.get(queryId)
    if (execution) delete execution.followup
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
    localSliceKey,
    localFetchedAt,
    journalEvents,
    cause,
  }: {
    queryId: string
    result: StoreResponse<TMeta>
    source: 'cache' | 'server'
    syncedAt: number | undefined
    sentAt?: number | undefined
    localSliceKey?: string | undefined
    localFetchedAt?: number | undefined
    journalEvents: readonly ProcessedCacheEvent[]
    cause?: TraceCause
  }): void {
    let shouldRefetch = false
    let hadEffectiveJournalEvents = false
    let settledSliceKey: string | undefined
    let leftSliceWaiters: string[] = []
    const eventEffects: AppliedEventEffect[] = []

    const execution = this.#executions.get(queryId)
    if (!execution) return
    const serviceName = execution.serviceName
    const revalidateQueryIds = new Set<string>()
    const fetchedAt = this.#clock.now()
    const touched = this.#transactOverServiceByName(serviceName, (service, touch) => {
      const query = service.queries.get(queryId)
      if (!query) return
      touch(queryId)
      const previousIds = query.rows.ids

      const getId = this.#getIdReader(query.desc.serviceName)
      const data = result.data
      const responseItems = Array.isArray(data) ? data : data == null ? [] : [data]
      const rebasePlan = planFetchRebase({
        responseItems,
        journalEvents,
        getId,
        isItemStale: (current, next) => this.#adapter.isItemStale(current, next),
      })

      const plan = buildFetchCommit({
        service,
        query,
        result,
        source,
        rebasePlan,
        pendingMutationEvents: this.#mutationExecutor.overlayEvents(query.desc.serviceName),
        getId,
        isItemStale: (current, next) => this.#adapter.isItemStale(current, next),
        meta: ('meta' in result ? result.meta : undefined) || this.#adapter.emptyMeta(),
        fetchedAt,
        sentAt,
        ...(cause === undefined ? {} : { cause }),
      })
      for (const laneKey of plan.deferredMutationLaneKeys) {
        this.#mutationExecutor.deferQueryIds(laneKey, [queryId])
      }
      hadEffectiveJournalEvents = rebasePlan.events.length > 0 || plan.overlapped
      shouldRefetch = this.#executions.get(queryId)?.followup !== undefined
      if (plan.materialize) {
        const previousRoot = service.materialized?.queryId
        if (previousRoot && previousRoot !== queryId && this.#listenerCount(previousRoot) === 0) {
          this.#retention.retain(previousRoot)
        }
      }
      const changes = applyFetchCommit(service, plan, {
        getId,
        isItemStale: (current, next) => this.#adapter.isItemStale(current, next),
      })
      // Rebase any active mutation lanes whose confirmed server row changed in this fetch.
      const fetchedProjectionEvents: QueuedEvent[] = []
      const visibleChanges: ProcessedCacheEvent[] = []
      for (const change of changes) {
        const accepted = this.#acceptLaneAuthoritative(
          query.desc.serviceName,
          change.type,
          change.item,
          'fetch',
          cause,
        )
        if (!accepted.handled) {
          visibleChanges.push(cause === undefined ? change : { ...change, cause })
          continue
        }
        if (!accepted.projection) continue
        const projectionEvent = this.#queuedProjectionEvent(accepted.projection, cause)
        if (projectionEvent) fetchedProjectionEvents.push(projectionEvent)
      }
      if (fetchedProjectionEvents.length > 0) {
        eventEffects.push(
          ...this.#applyServiceEvents({
            service,
            serviceName: query.desc.serviceName,
            events: fetchedProjectionEvents,
            touch,
            excludeQueryId: queryId,
          }),
        )
      }
      execution.fetchedRevision = ++this.#fetchRevision
      // Replay first so the slice's committed row set includes events that arrived in flight.
      if (plan.replayEvents.length > 0) {
        replayFetchedQueryFromEvents({
          service,
          queryId,
          // A pending write was projected before this response rebased it: place its
          // row by the value it has now, on top of what the server just said.
          events: plan.replayEvents.map(event => {
            if (event.mode !== 'optimistic' || event.type === 'removed') return event
            const item = service.entities.get(event.itemId)
            return item === undefined ? event : { ...event, item }
          }),
          touch,
          getId,
          itemAdded: meta => this.#adapter.itemAdded(meta),
          itemRemoved: meta => this.#adapter.itemRemoved(meta),
        })
      }
      const liveQuery = service.queries.get(queryId)
      let sliceCommit: DroppedSliceCommit | null = null
      if (liveQuery) {
        if (source === 'server') {
          if (!isLocallyMaintainedAllQuery(liveQuery)) {
            if (liveQuery.serverDecided) {
              leftSliceWaiters = this.#dissolveSlice(service, liveQuery, revalidateQueryIds)
            }
            leftSliceWaiters = leftSliceWaiters.concat(
              this.#coverage.leaveSlice(serviceName, queryId),
            )
          }
          sliceCommit = this.#coverage.commitServerQuery(
            liveQuery,
            previousIds,
            syncedAt,
            fetchedAt,
          )
          settledSliceKey = sliceCommit?.slice.key
        } else {
          this.#coverage.commitLocalQuery(liveQuery, localSliceKey, syncedAt, localFetchedAt)
        }
      }
      eventEffects.push(
        ...this.#updateQueriesForEvents({
          service,
          serviceName: query.desc.serviceName,
          processedEvents: visibleChanges,
          membershipScope: plan.completeSet ? 'all-matching' : 'visible-only',
          touch,
          excludeQueryId: queryId,
        }),
      )
      this.#followRefetchedSlice(service, queryId, sliceCommit, touch, revalidateQueryIds)
    })
    // Discovering a row in another query does not establish that it was created
    // during this fetch. Only revisions of already-known entities belong in replay.
    this.#fetchEventJournal.record(
      eventEffects
        .map(({ event }) => event)
        .filter(
          event =>
            !(event.mode === 'server' && event.source === 'fetch' && event.previousItem === null),
        ),
    )
    this.#notify(touched)

    // Fetch diffs share event publication with realtime, except they cannot
    // trigger refetch-mode queries: a refetch-on-diff would cycle.
    const publishedEffects = this.#publishServiceEventEffects(serviceName, eventEffects, 'none')
    const serverMaintainedQueriesToRefetch = publishedEffects.reconcileQueryIds
    for (const id of revalidateQueryIds) serverMaintainedQueriesToRefetch.add(id)

    const query = this.#getQuery(queryId)
    const service = serviceName === undefined ? undefined : this.#state.get(serviceName)
    const isMaterializedRoot = service?.materialized?.queryId === queryId
    const shouldRunFollowup = this.#listenerCount(queryId) > 0 || isMaterializedRoot
    // Re-read followup after #notify / #publishServiceEventEffects so a re-entrant
    // refetch started by a listener is not duplicated with a second concurrent fetch.
    const liveHasFollowup = this.#executions.get(queryId)?.followup !== undefined

    if (liveHasFollowup && shouldRunFollowup) {
      serverMaintainedQueriesToRefetch.delete(queryId)
      this.#dispatch(queryId, this.#takeFollowupFetchContext(queryId))
    } else if (shouldRefetch && !shouldRunFollowup) {
      if (liveHasFollowup) this.#takeFollowupFetchContext(queryId)
      if (
        !this.#disposed &&
        query &&
        !query.state.isFetching &&
        queryPolicy(query.maintenance).responseMode !== 'snapshot'
      ) {
        this.#owe(queryId)
      }
    } else if (
      hadEffectiveJournalEvents &&
      (!query || queryPolicy(query.maintenance).responseMode !== 'snapshot')
    ) {
      // Even exact replay cannot prove every server-maintained membership/order
      // edge. One gated trailing reconciliation guarantees convergence.
      serverMaintainedQueriesToRefetch.add(queryId)
    }

    this.#requestAll(
      new Map(
        [...serverMaintainedQueriesToRefetch].map(id => [
          id,
          {
            force: id === service?.materialized?.queryId,
            ...(publishedEffects.reconcileCauses.has(id)
              ? { causes: publishedEffects.reconcileCauses.get(id)! }
              : {}),
          },
        ]),
      ),
    )
    if (settledSliceKey !== undefined) {
      this.#wakeWaiters(this.#coverage.releaseWaiters(serviceName, settledSliceKey))
    } else {
      // A response that did not commit its slice (an older twin's, or one that showed
      // only the server can answer the query) still ended a request reads may be
      // waiting on.
      this.#wakeWaiters([...leftSliceWaiters, ...this.#coverage.endInFlight(serviceName, queryId)])
    }
  }

  #fetchFailed({ queryId, error }: { queryId: string; error: Error }): void {
    let shouldRefetch = false

    const touched = this.#transactOverService(queryId, (service, query) => {
      if (!query) return

      shouldRefetch = this.#executions.get(queryId)?.followup !== undefined
      commitQuery(service, {
        ...query!,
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
    const serviceName = this.#executions.get(queryId)?.serviceName
    // Mark pending and invalidate the slice before #notify so a listener that
    // synchronously calls refetch() starts its attempt after this failure's seq.
    if (!this.#disposed && (this.#adapter.isRetryableError?.(error) ?? true)) {
      this.#owe(queryId)
    }
    const waiters =
      !this.#disposed && serviceName !== undefined
        ? this.#coverage.markFailed(serviceName, queryId)
        : []
    this.#notify(touched)
    if (this.#disposed) return

    const isMaterializedRoot =
      serviceName !== undefined && this.#state.get(serviceName)?.materialized?.queryId === queryId
    const liveHasFollowup = this.#executions.get(queryId)?.followup !== undefined
    if (liveHasFollowup && (this.#listenerCount(queryId) > 0 || isMaterializedRoot)) {
      this.#dispatch(queryId, this.#takeFollowupFetchContext(queryId))
    } else if (shouldRefetch && !(this.#listenerCount(queryId) > 0 || isMaterializedRoot)) {
      if (liveHasFollowup) this.#takeFollowupFetchContext(queryId)
      const current = this.#getQuery(queryId)
      if (current && !current.state.isFetching) {
        this.#owe(queryId)
      }
    }
    this.#wakeWaiters(waiters)
  }

  /** Discard an unsafe response and reconcile from a fresh journal cursor. */
  #discardFetchedResponse(queryId: string): void {
    const touched = this.#transactOverService(queryId, (service, query) => {
      if (!query) return
      commitQuery(service, {
        ...query,
        state: { ...query.state, isFetching: false },
      })
    })

    const serviceName = this.#executions.get(queryId)?.serviceName
    const isMaterializedRoot =
      serviceName !== undefined && this.#state.get(serviceName)?.materialized?.queryId === queryId
    this.#require(queryId)
    this.#reconciliation.request(queryId, {
      force: isMaterializedRoot,
      ...this.#causeContext('fetch-rebase'),
    })
    // An immediate reconciliation has already restored isFetching=true; hidden
    // or inactive queries expose the settled state and remain pending instead.
    this.#notify(touched)
    if (serviceName !== undefined) {
      this.#wakeWaiters(this.#coverage.endInFlight(serviceName, queryId))
    }
  }

  // Realtime event handling
  #subscribeToRealtime(queryId: string): void {
    const query = this.#getQuery(queryId)
    if (!query) return

    this.#subscribeToRealtimeService(query.desc.serviceName)
  }

  #subscribeToRealtimeService(serviceName: string): void {
    // check if already subscribed to the events of this service
    if (this.#disposed || this.#realtime.has(serviceName)) return
    if (!this.#adapter.subscribe) return // Real-time not supported by this adapter

    const created = (item: unknown) => this.#queueEvent(serviceName, { type: 'created', item })
    const updated = (item: unknown) => this.#queueEvent(serviceName, { type: 'updated', item })
    const patched = (item: unknown) => this.#queueEvent(serviceName, { type: 'patched', item })
    const removed = (item: unknown) => this.#queueEvent(serviceName, { type: 'removed', item })

    const unsubscribe = this.#adapter.subscribe(serviceName, {
      created,
      updated,
      patched,
      removed,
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

  /** Push an authoritative event onto the atomic queue. */
  #enqueueAuthoritativeEvent(
    serviceName: string,
    event: Event,
    source: 'realtime' | 'mutation',
    cause?: TraceCause,
  ): void {
    this.#eventQueue.push({
      mode: 'server',
      source,
      serviceName,
      type: event.type,
      item: event.item,
      ...(cause ? { cause } : {}),
    })
  }

  #queuedProjectionEvent(
    change: ProjectionChange,
    cause?: TraceCause,
    syncedUpdate?: { type: Event['type']; item: unknown },
  ): QueuedEvent | null {
    const event = this.#projectionEvent(change)
    if (!event) return null
    return {
      mode: 'optimistic',
      serviceName: change.lane.serviceName,
      type: event.type,
      item: event.item,
      mutationLaneKey: change.lane.key,
      hasOptimistic: change.hasOptimistic,
      ...(syncedUpdate === undefined ? {} : { syncedUpdate }),
      ...(change.membershipOnly ? { membershipOnly: true } : {}),
      ...(cause === undefined ? {} : { cause }),
    }
  }

  /** Apply an event immediately — used for mutation results and optimistic writes. */
  #processEvent(serviceName: string, event: Event, cause?: TraceCause): void {
    this.#ingestAuthoritativeEvent(serviceName, event, {
      immediate: true,
      source: 'mutation',
      ...(cause ? { cause } : {}),
    })
  }

  /** Queue a realtime event for batched processing. */
  #queueEvent(serviceName: string, event: Event): void {
    this.#ingestAuthoritativeEvent(serviceName, event, {
      immediate: false,
      source: 'realtime',
    })
  }

  #ingestAuthoritativeEvent(
    serviceName: string,
    event: Event,
    context:
      | { immediate: false; source: 'realtime' }
      | { immediate: true; source: 'mutation'; cause?: TraceCause },
  ): void {
    if (this.#disposed) return
    const items = Array.isArray(event.item) ? event.item : [event.item]
    for (const item of items) {
      const cause =
        context.source === 'realtime'
          ? this.#emitRealtime(serviceName, event.type, item)
          : context.cause
      if (context.source === 'realtime') {
        const itemId = this.#getIdWarn(serviceName, item)
        const realtimeEvent = { serviceName, type: event.type, item }
        if (
          event.type !== 'removed' &&
          itemId !== undefined &&
          (isIdOnlyRealtimePayload(item, itemId) ||
            this.#adapter.isInvalidationEvent?.(realtimeEvent) === true)
        ) {
          this.#eventQueue.push({
            mode: 'invalidation',
            serviceName,
            itemId: entityKey(itemId),
            ...(cause === undefined ? {} : { cause }),
          })
          continue
        }
      }
      const accepted = this.#acceptLaneAuthoritative(
        serviceName,
        event.type,
        item,
        context.source,
        cause,
      )
      if (!accepted.handled) {
        this.#enqueueAuthoritativeEvent(
          serviceName,
          { type: event.type, item },
          context.source,
          cause,
        )
        continue
      }
      if (accepted.projection) {
        const syncedUpdate = accepted.projection.membershipOnly
          ? undefined
          : { type: event.type, item }
        const projected = this.#applyProjection(accepted.projection, false, cause, syncedUpdate)
        if (!projected && syncedUpdate) {
          this.#syncReplicaFromLane(
            serviceName,
            entityKey(accepted.projection.lane.id),
            accepted.projection.hasOptimistic,
            syncedUpdate,
          )
        }
      }
    }

    if (this.#eventQueue.length === 0) return

    if (context.immediate) {
      this.#processQueuedEvents()
      return
    }

    if (!this.#eventBatchProcessingTimer && !this.#processingEventQueue) {
      // process all events in a short interval as a batch later
      if (this.#eventBatchInterval) {
        this.#eventBatchProcessingTimer = this.#clock.setTimeout(() => {
          this.#eventBatchProcessingTimer = null
          this.#processQueuedEvents()
        }, this.#eventBatchInterval)
      } else {
        // batching is disabled, process each event immediately
        this.#processQueuedEvents()
      }
    }
  }

  #acceptLaneAuthoritative(
    serviceName: string,
    type: Event['type'],
    item: unknown,
    source: 'realtime' | 'mutation' | 'fetch',
    cause?: TraceCause,
  ): LaneAuthoritativeAcceptance {
    const accepted = this.#mutationExecutor.acceptAuthoritative(serviceName, type, item)
    if (!accepted.handled) return accepted
    const { transition } = accepted
    if (!transition) return { handled: true, projection: null }
    this.#fetchEventJournal.record([
      {
        ...transition.event,
        source,
        ...(cause === undefined ? {} : { cause }),
      },
    ])
    return { handled: true, projection: transition.projection }
  }

  #applyServiceEvents({
    service,
    serviceName,
    events,
    touch,
    excludeQueryId,
  }: {
    service: ServiceState<TMeta>
    serviceName: string
    events: QueuedEvent[]
    touch: (queryId: string) => void
    excludeQueryId?: string
  }): AppliedEventEffect[] {
    const getId = this.#getIdReader(serviceName)
    const processedEvents: ProcessedCacheEvent[] = []
    applyEventsToService({
      service,
      serviceName,
      events,
      getId,
      isItemStale: (current, next) => this.#adapter.isItemStale(current, next),
      processedEvents,
    })
    return this.#updateQueriesForEvents({
      service,
      serviceName,
      processedEvents,
      membershipScope: 'all-matching',
      touch,
      ...(excludeQueryId ? { excludeQueryId } : {}),
    })
  }

  #updateQueriesForEvents({
    service,
    serviceName,
    processedEvents,
    membershipScope,
    touch,
    excludeQueryId,
  }: {
    service: ServiceState<TMeta>
    serviceName: string
    processedEvents: readonly ProcessedCacheEvent[]
    membershipScope: QueryMembershipScope
    touch: (queryId: string) => void
    excludeQueryId?: string
  }): AppliedEventEffect[] {
    if (processedEvents.length === 0) return []
    const getId = this.#getIdReader(serviceName)
    let slices = this.#coverage.trustedSlices(serviceName)
    return processedEvents.map(event => {
      const reconcileQueryIds = new Set<string>()
      const queryEffects = this.#telemetry.active
        ? new Map<string, 'merged' | 'reconcile'>()
        : undefined
      if (membershipScope === 'all-matching') {
        // A slice that took a row on no new evidence owes a refetch from here on, so
        // its lists and the reads it covered each show the row and ask the server.
        const unproven = this.#coverage.applyVisibleEvent(
          serviceName,
          event,
          service.entities.get(event.itemId) ?? event.item,
        )
        for (const ownerId of unproven) {
          this.#require(ownerId)
          reconcileQueryIds.add(ownerId)
        }
        if (unproven.length > 0) slices = this.#coverage.trustedSlices(serviceName)
      }
      const selectedQueries = new Set<string>()
      for (const [queryId, query] of service.queries) {
        if (
          queryId !== excludeQueryId &&
          queryPolicy(query.maintenance).mergeEvents &&
          query.state.status === 'success' &&
          hasCoveredFindSource(query, this.#localReadContext, slices)
        ) {
          selectedQueries.add(queryId)
        }
      }
      updateQueriesFromEvents({
        service,
        appliedItems: [event],
        membershipScope,
        excludeQueryIds: selectedQueries,
        touch,
        getId,
        itemAdded: meta => this.#adapter.itemAdded(meta),
        itemRemoved: meta => this.#adapter.itemRemoved(meta),
        serverMaintainedQueriesToRefetch: reconcileQueryIds,
        ...(queryEffects
          ? {
              onEffect: (queryId: string, effect: 'merged' | 'reconcile') =>
                queryEffects.set(queryId, effect),
            }
          : {}),
        ...(excludeQueryId ? { excludeQueryId } : {}),
      })
      for (const queryId of selectedQueries) {
        const query = service.queries.get(queryId)
        if (!query) continue
        const result = reapplyCoveredFind(service, query, this.#localReadContext, slices)
        if (result === 'unavailable') {
          // A row local state can't decide made the local answer unprovable.
          reconcileQueryIds.add(queryId)
          queryEffects?.set(queryId, 'reconcile')
          continue
        }
        if (result !== 'changed') continue
        touch(queryId)
        queryEffects?.set(queryId, 'merged')
      }
      return { event, reconcileQueryIds, ...(queryEffects ? { queryEffects } : {}) }
    })
  }

  #publishServiceEventEffects(
    serviceName: string,
    effects: readonly AppliedEventEffect[],
    refetchPolicy: 'realtime' | 'none',
  ): PublishedEventEffects {
    const immediateReconciles = new Set<string>()
    const reconcileCauses = new Map<string, TraceCause[]>()
    const fallbackCauses = this.#telemetry.active
      ? new Map<ProcessedCacheEvent, TraceCause | undefined>()
      : undefined
    const causeFor = (event: ProcessedCacheEvent): TraceCause | undefined => {
      if (event.cause) return event.cause
      if (!fallbackCauses) return undefined
      if (!fallbackCauses.has(event)) {
        fallbackCauses.set(event, this.#telemetry.fallbackCause(event))
      }
      return fallbackCauses.get(event)
    }
    const hasAuthoritative =
      refetchPolicy === 'realtime' && effects.some(effect => effect.event.mode === 'server')
    const addReconcile = (queryId: string, cause?: TraceCause) => {
      immediateReconciles.add(queryId)
      if (!cause) return
      const merged = this.#telemetry.merge(reconcileCauses.get(queryId), [cause])
      if (merged) reconcileCauses.set(queryId, merged)
    }

    for (const { event, reconcileQueryIds, queryEffects } of effects) {
      const cause = causeFor(event)
      const deferred =
        event.mode === 'optimistic' &&
        this.#mutationExecutor.deferQueryIds(event.mutationLaneKey, reconcileQueryIds)
      if (!deferred) {
        for (const queryId of reconcileQueryIds) addReconcile(queryId, cause)
      }

      // Relational filters need projected dependency changes immediately so
      // they can recompute locally. Their listener distinguishes projections
      // from authoritative events and only the latter may trigger a refetch.
      const projectionSettled =
        event.mode === 'optimistic' &&
        !this.#mutationExecutor.deferProjection(event.mutationLaneKey, event)
      this.#emitProcessedEvent(event)
      if (projectionSettled) this.#emitProjectionSettlement(event)

      if (refetchPolicy === 'realtime') {
        const refetchableQueryIds = this.#refetchableQueryIds(serviceName)
        if (event.mode === 'server') {
          for (const queryId of refetchableQueryIds) {
            queryEffects?.set(queryId, 'reconcile')
            addReconcile(queryId, cause)
          }
        } else if (event.mode === 'optimistic' && !hasAuthoritative) {
          const deferred = this.#mutationExecutor.deferQueryIds(
            event.mutationLaneKey,
            refetchableQueryIds,
          )
          if (!deferred) {
            for (const queryId of refetchableQueryIds) {
              queryEffects?.set(queryId, 'reconcile')
              addReconcile(queryId, cause)
            }
          }
        }
      }
    }

    for (const { event, queryEffects } of effects) {
      if (!this.#telemetry.active) break
      const cause = causeFor(event)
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

    return { reconcileQueryIds: immediateReconciles, reconcileCauses }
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

  #processQueuedEvents(): void {
    if (
      this.#processingEventQueue ||
      (this.#eventQueue.length === 0 && this.#appliedEventQueue.length === 0)
    ) {
      return
    }

    this.#processingEventQueue = true
    try {
      while (this.#eventQueue.length > 0 || this.#appliedEventQueue.length > 0) {
        const eventsByService = groupEventsByService(this.#eventQueue)
        const appliedEventsByService = groupEventsByService(this.#appliedEventQueue)
        this.#eventQueue = []
        this.#appliedEventQueue = []

        const touchedQueryIds = new Set<string>()
        const followups: Array<{
          serviceName: string
          effects: AppliedEventEffect[]
          invalidations: RealtimeInvalidation[]
        }> = []

        // Apply every service's events before notifying anyone — the batch is the
        // atomicity unit for observers. Notifying per service would let a relational
        // query spanning services A and B compute a wasted intermediate snapshot
        // after A's events but before B's, and non-React subscribers would observe
        // the intermediate state.
        const serviceNames = new Set([
          ...Object.keys(eventsByService),
          ...Object.keys(appliedEventsByService),
        ])
        for (const serviceName of serviceNames) {
          const events: QueuedEvent[] = []
          const invalidations: RealtimeInvalidation[] = []
          for (const event of eventsByService[serviceName] ?? []) {
            if (event.mode === 'invalidation') invalidations.push(event)
            else events.push(event)
          }
          const appliedEvents = appliedEventsByService[serviceName] ?? []
          let effects: AppliedEventEffect[] = []
          let appliedEffects: AppliedEventEffect[] = []

          const modifiedQueries = this.#transactOverServiceByName(serviceName, (service, touch) => {
            if (events.length > 0) {
              effects = this.#applyServiceEvents({
                service,
                serviceName,
                events,
                touch,
              })
            }
            if (appliedEvents.length > 0) {
              appliedEffects = this.#updateQueriesForEvents({
                service,
                serviceName,
                processedEvents: appliedEvents,
                membershipScope: 'all-matching',
                touch,
              })
            }
          })

          // Record only events that changed the entity cache or established a row's
          // membership (a late create, which a response computed before the row
          // existed would miss). The fetch rebase replays these over any response
          // snapshot dispatched earlier.
          this.#fetchEventJournal.record(effects.map(({ event }) => event))

          for (const queryId of modifiedQueries) {
            touchedQueryIds.add(queryId)
          }
          followups.push({
            serviceName,
            effects: [...effects, ...appliedEffects],
            invalidations,
          })
        }

        // Notify once per batch, after all services have applied.
        for (const queryId of touchedQueryIds) {
          this.#invokeListeners(queryId)
        }
        if (touchedQueryIds.size > 0) {
          this.#invokeGlobalListeners()
        }

        for (const { serviceName, effects, invalidations } of followups) {
          const publishedEffects = this.#publishServiceEventEffects(
            serviceName,
            effects,
            'realtime',
          )
          // Server-maintained queries can't merge events locally: reconcile active
          // ones through the gate (cooldown + hidden-tab deferral); the gate marks
          // inactive cached ones pending so their next subscription reconciles.
          this.#requestAll(
            new Map(
              [...publishedEffects.reconcileQueryIds].map(queryId => [
                queryId,
                publishedEffects.reconcileCauses.has(queryId)
                  ? { causes: publishedEffects.reconcileCauses.get(queryId)! }
                  : {},
              ]),
            ),
          )
          this.#publishRealtimeInvalidations(serviceName, invalidations)
        }

        // Trim only after every listener has seen the batch: relational filters
        // resolve rows of other services from the cache while reacting.
        for (const { serviceName, effects } of followups) {
          this.#trimUnreferencedEntities(
            serviceName,
            effects.map(({ event }) => event.itemId),
          )
        }
      }
    } finally {
      this.#processingEventQueue = false
    }
  }

  #emitProcessedEvent(event: ProcessedCacheEvent): void {
    for (const listener of this.#processedEventListeners) {
      try {
        listener(event)
      } catch (error) {
        this.#reportListenerError('processed-event', error)
      }
    }
  }

  #publishRealtimeInvalidations(
    serviceName: string,
    invalidations: readonly RealtimeInvalidation[],
  ): void {
    if (invalidations.length === 0) return
    const service = this.#state.get(serviceName)

    const requests = new Map<string, { force: boolean; causes?: TraceCause[] }>()
    if (service) {
      for (const invalidation of invalidations) {
        for (const query of service.queries.values()) {
          if (query.config.skip || queryPolicy(query.maintenance).responseMode === 'snapshot')
            continue
          if (
            query.desc.method === 'get' &&
            entityKey(query.desc.resourceId) !== invalidation.itemId
          ) {
            continue
          }
          const current = requests.get(query.queryId)
          const causes = this.#telemetry.merge(
            current?.causes,
            invalidation.cause ? [invalidation.cause] : undefined,
          )
          requests.set(query.queryId, {
            force: current?.force === true || service.materialized?.queryId === query.queryId,
            ...(causes ? { causes: [...causes] } : {}),
          })
        }
      }
    }

    this.#requestAll(requests)

    // Give cache-owning reconciliations the first opportunity to refresh the
    // entity before dependent query graphs react to the invalidation.
    for (const invalidation of invalidations) {
      this.#emitRealtimeInvalidation(invalidation)
    }
  }

  #emitRealtimeInvalidation(event: RealtimeInvalidation): void {
    for (const listener of this.#invalidationListeners) {
      try {
        listener(event)
      } catch (error) {
        this.#reportListenerError('invalidation', error)
      }
    }
  }

  #emitProjectionSettlement(event: ProcessedProjectionEvent): void {
    for (const listener of this.#projectionSettlementListeners) {
      try {
        listener(event)
      } catch (error) {
        this.#reportListenerError('projection-settlement', error)
      }
    }
  }

  #refetchableQueryIds(serviceName: string): string[] {
    const service = this.getState().get(serviceName)
    if (!service) return []
    // Include inactive refetch queries so ReconcileScheduler marks them pending for
    // the next subscriber rather than serving stale data within staleTime.
    return [...service.queries.values()]
      .filter(query => queryPolicy(query.maintenance).refetchEvents)
      .map(query => query.queryId)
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
    if (!force && this.#listenerCount(queryId) === 0) return { kind: 'inactive' }

    let preparation: ReconcilePreparation | undefined
    this.#transactOverService(queryId, (service, query) => {
      const plan = query && this.#planWait(query)
      if (plan?.kind === 'local') {
        const changed =
          commitLocalAnswer(service, query!, plan.answer, this.#coverage) === 'changed'
        preparation = { kind: 'local', changed }
      } else if (plan?.kind === 'removed') {
        preparation = { kind: 'local', changed: false }
      } else if (plan?.kind === 'wait') {
        this.#coverage.addWaiter(query!.desc.serviceName, plan.sliceKey, queryId)
        preparation = { kind: 'wait' }
      }
    })
    return preparation ?? { kind: this.#connection.isHidden() ? 'hidden' : 'network' }
  }

  /** How a settled query maintained by events can be brought current, if not by the server. */
  #planWait(query: Query<unknown, TMeta, unknown>): ReconcilePlan<TMeta> | null {
    if (!queryPolicy(query.maintenance).mergeEvents) return null
    // A get's error may be the answer: its row was removed.
    if (query.state.status !== 'success' && query.desc.method !== 'get') return null
    if (query.state.status === 'loading') return null
    return planReconcile(query, this.#localReadContext)
  }

  /**
   * Request several reconciles as one: every query is owed before any is planned, so
   * none is answered from a slice about to be asked again, and slice owners are
   * planned first, so reads they will cover can wait for them.
   */
  #requestAll(
    requests: ReadonlyMap<string, { force?: boolean; causes?: readonly TraceCause[] }>,
  ): void {
    for (const queryId of requests.keys()) this.#require(queryId)
    const isList = (queryId: string) => {
      const query = this.#getQuery(queryId)
      return query !== undefined && isLocallyMaintainedAllQuery(query)
    }
    const ordered = [...requests].sort(([a], [b]) => Number(isList(b)) - Number(isList(a)))
    for (const [queryId, options] of ordered) this.#reconciliation.request(queryId, options)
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
   * their next subscriber refetches; a materialized `.all()` root refetches even
   * with no subscribers, since local reads depend on its completeness.
   */
  refetchQueries(serviceName?: string): void {
    for (const [name, service] of this.getState()) {
      if (serviceName !== undefined && name !== serviceName) continue
      this.#invalidateService(name)
      const active: Query<unknown, TMeta, unknown>[] = []
      for (const query of service.queries.values()) {
        if (query.config.skip) continue
        if (
          this.#listenerCount(query.queryId) > 0 ||
          query.queryId === service.materialized?.queryId
        ) {
          active.push(query)
        } else {
          this.#owe(query.queryId)
        }
      }
      // The root, then other lists, go first, so the reads they will answer can wait
      // for them rather than ask too. `refetch()` records an in-flight follow-up,
      // guaranteeing exactly one instead of a second fetch in the same generation.
      const rank = (query: Query<unknown, TMeta, unknown>) =>
        query.queryId === service.materialized?.queryId
          ? 0
          : isLocallyMaintainedAllQuery(query)
            ? 1
            : 2
      active.sort((a, b) => rank(a) - rank(b))
      for (const query of active) {
        const plan = this.#planWait(service.queries.get(query.queryId) ?? query)
        if (plan?.kind === 'wait') {
          this.#reconciliation.markPending(query.queryId)
          this.#coverage.addWaiter(name, plan.sliceKey, query.queryId)
        } else {
          this.refetch(query.queryId)
        }
      }
    }
  }

  // Optimistic mutation support: lanes always base on confirmed server entities.
  #getSyncedEntity(serviceName: string, id: string | number): unknown {
    const service = this.#state.get(serviceName)
    if (!service) return null
    return replicaOf(service).getSynced(entityKey(id)) ?? null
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
  #getQuery(queryId: string): Query<unknown, TMeta, unknown> | undefined {
    const serviceName = this.#executions.get(queryId)?.serviceName
    if (serviceName) {
      const service = this.getState().get(serviceName)
      if (service) {
        return service.queries.get(queryId)
      }
    }
    return undefined
  }

  /** Notify listeners of the touched queries synchronously, then global listeners. */
  #notify(queryIds: Set<string>): void {
    if (queryIds.size === 0) return
    for (const queryId of queryIds) {
      this.#invokeListeners(queryId)
    }
    this.#invokeGlobalListeners()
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
      for (const queryId of ids) {
        this.#invokeListeners(queryId)
      }
      this.#invokeGlobalListeners()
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
    if (!serviceName) return new Set()

    return this.#transactOverServiceByName(serviceName, (service, touch) => {
      fn(service, service.queries.get(queryId))
      touch(queryId)
    })
  }

  /** See #transactOverService — same contract, keyed by service name. */
  #transactOverServiceByName(
    serviceName: string,
    fn: (service: ServiceState<TMeta>, touch: (queryId: string) => void) => void,
  ): Set<string> {
    if (this.#disposed || !serviceName) return new Set()

    // initialise the service structure if needed
    if (!this.getState().get(serviceName)) {
      this.getState().set(serviceName, createServiceState(this.#getIdReader(serviceName)))
    }

    const modifiedQueries = new Set<string>()
    const touch = (queryId: string) => modifiedQueries.add(queryId)
    const service = this.#state.get(serviceName)
    if (service) {
      fn(service, touch)
    }
    return modifiedQueries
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
        if (service.materialized?.queryId === queryId) {
          delete service.materialized
        }
      }
    })
    const waiters =
      serviceName !== undefined ? this.#coverage.unregisterQuery(serviceName, queryId) : []
    this.#executions.delete(queryId)
    if (serviceName) this.#pruneService(serviceName)
    if (removed) this.#invokeGlobalListeners()
    this.#wakeWaiters(waiters)
  }

  #pruneService(serviceName: string): void {
    const service = this.#state.get(serviceName)
    if (service?.materialized || this.#dependencyOwners.has(serviceName)) return
    if (service) {
      const journaled = this.#fetchEventJournal.journaledItemIds(serviceName)
      const spared: EntityKey[] = []
      const replica = replicaOf(service)
      for (const key of replica.synced.keys()) {
        if (this.#isUnreferenced(service, serviceName, key)) {
          if (journaled.has(key)) spared.push(key)
          else replica.deleteSynced(key)
        }
      }
      service.droppedEntityIds?.clear()
      if (spared.length > 0) this.#trimUnreferencedEntities(serviceName, spared)
      if (service.queries.size > 0 || service.entities.size > 0 || replica.synced.size > 0) return
      this.#state.delete(serviceName)
      this.#coverage.deleteService(serviceName)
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
   * until it settles — its response rebases them over the cached entity. A
   * materialized service keeps everything.
   */
  #trimUnreferencedEntities(serviceName: string, touched: readonly EntityKey[] = []): void {
    const service = this.#state.get(serviceName)
    if (!service || service.materialized) {
      service?.droppedEntityIds?.clear()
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
      if (this.#isUnreferenced(service, serviceName, key)) replicaOf(service).deleteSynced(key)
    }
  }

  /**
   * Count a moment the whole service may have missed changes: no list vouches until
   * synced again, and rows no query holds, which nothing will refetch, leave the cache.
   */
  #invalidateService(serviceName: string): void {
    const service = this.#state.get(serviceName)
    if (!service) return
    this.#coverage.invalidateService(serviceName)
    const replica = replicaOf(service)
    replica.invalidate()
    if (service.materialized || this.#dependencyOwners.has(serviceName)) return
    const journaled = this.#fetchEventJournal.journaledItemIds(serviceName)
    for (const key of replica.synced.keys()) {
      if (this.#isUnreferenced(service, serviceName, key) && !journaled.has(key)) {
        replica.deleteSynced(key)
      }
    }
    this.#unreferencedEntities.delete(serviceName)
  }

  #isUnreferenced(service: ServiceState<TMeta>, serviceName: string, key: EntityKey): boolean {
    return (
      (replicaOf(service).hasSynced(key) || service.entities.has(key)) &&
      !service.itemQueryIndex.has(key) &&
      !this.#mutationExecutor.hasPending(serviceName, key)
    )
  }

  // Internal helpers
  /**
   * The effective matcher for a query: the per-query `matcher` factory from config
   * wins, else the adapter's. The casts across the typed-factory/unknown-item
   * boundary live here and nowhere else.
   */
  #resolveMatcher(
    serviceName: string,
    config: QueryConfig<unknown, unknown>,
    filters: Record<string, unknown> | undefined,
  ): (item: unknown) => MatchResult {
    return config.matcher
      ? (config.matcher(filters as never) as (item: unknown) => MatchResult)
      : (this.#adapter.matcher(filters as TQuery | undefined, undefined, {
          serviceName,
        }) as (item: unknown) => boolean)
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

  #invokeListeners(queryId: string): void {
    const listeners = this.#executions.get(queryId)?.listeners
    if (listeners) {
      const state = this.getQueryState(queryId)
      if (state) {
        for (const listener of listeners) {
          try {
            listener(state)
          } catch (error) {
            this.#reportListenerError('query', error)
          }
        }
      }
    }
  }

  #addGlobalListener(fn: (state: Map<string, ServiceState<TMeta>>) => void): () => void {
    this.#globalListeners.add(fn)
    return () => {
      this.#globalListeners.delete(fn)
    }
  }

  #invokeGlobalListeners(): void {
    const state = this.getState()
    for (const listener of this.#globalListeners) {
      try {
        listener(state)
      } catch (error) {
        this.#reportListenerError('global', error)
      }
    }
  }

  #reportListenerError(
    kind: 'query' | 'global' | 'processed-event' | 'invalidation' | 'projection-settlement',
    error: unknown,
  ): void {
    try {
      console.error(`figbird: ${kind} listener threw`, error)
    } catch {
      // Error reporting must never re-enter or abort the store's update loop.
    }
  }

  #listenerCount(queryId: string): number {
    return this.#executions.get(queryId)?.listeners.size ?? 0
  }
}
