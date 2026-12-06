import { systemClock, type Clock, type ClockTimer } from './clock.js'
import { compileQueryMaintenance, queryPolicy } from './queryMaintenance.js'
import { applyFetchCommit, buildFetchCommit, type StoreResponse } from './fetchCommit.js'
import { queryPage, EMPTY_PAGE, type QueryPage } from '../adapters/queryPage.js'
import { ReconcileScheduler, type ReconcilePreparation } from './reconcileScheduler.js'
import { commitQuery, deleteQuery } from './queryResults.js'
import { QueryRetention } from './queryRetention.js'
import { locallySupportedOperators, type Adapter, type QueryResponse } from '../adapters/adapter.js'
import { isEphemeralQuery } from './queryIdentity.js'
import { type FigbirdEventEmitter, type FetchReason, type TraceCause } from './events.js'
import { QueryTelemetry } from './queryTelemetry.js'
import type { MutationActivity } from './mutationTracker.js'
import { MutationExecutor } from './mutationExecutor.js'
import { type RegisteredMutation, type ScheduledMutationControl } from './mutationQueue.js'
import { FetchEventJournal, planFetchRebase } from './fetchRebase.js'
import { ABSENT, type ProjectionChange } from './mutationLanes.js'
import type { ForeignKey } from './schema.js'
import {
  applyEventsToService,
  applyVisibleEventToQuery,
  createServiceState,
  isCompleteSetQuery,
  groupEventsByService,
  replayFetchedQueryFromEvents,
  reapplyQueryFromEntities,
  updateQueriesFromEvents,
  windowLimit,
  type QueryMembershipScope,
} from './windowMaintenance.js'
import {
  entityKey,
  queryOfParams,
  type EntityKey,
  type Event,
  type FindQueryConfig,
  type GetQueryConfig,
  type ItemId,
  type MatchResult,
  type MutationDescriptor,
  type ProcessedProjectionEvent,
  type ProcessedCacheEvent,
  type Query,
  type QueryConfig,
  type QueryDescriptor,
  type QueryExecutionOptions,
  type QueryGraphRef,
  type QueryState,
  type QueuedEvent,
  type RealtimeInvalidation,
  type ServiceState,
} from './queryTypes.js'
import { defaultRetryDelay, resolveRetryDelay } from './retryDelay.js'
import { normalizeError } from './errors.js'
import { isWithinStaleTime } from './staleTime.js'
import { sameValue } from './valueEquality.js'
import { findInsertIndex } from './windowDecision.js'
import { compareValues, type ValueComparator } from './sort.js'

/**
 * Where the store learns whether the tab is visible. Injectable for tests and
 * non-browser environments; the default reads `document.visibilityState`.
 */
export interface VisibilitySource {
  isHidden(): boolean
  /** Notify on visibility changes. Returns an unsubscribe function. */
  onChange(listener: () => void): () => void
}

/**
 * Where the store learns whether realtime events were missed. Without one, every
 * transport reconnect counts as missed. Implement it when the application can tell
 * better than the transport, for example from a server-issued event sequence.
 */
export interface ContinuitySource {
  /**
   * Called after each transport reconnect, which is reported at once; only the
   * reconnect sweep waits for the answer. Return `false` only when no realtime
   * events were missed while disconnected. Anything else reconciles: `true`, an
   * error, or no answer within 30 seconds. A newer disconnect or reconnect
   * supersedes an answer still pending, and Figbird drops it, so each answer must
   * cover every event since the last answer Figbird acted on, not just since the
   * previous reconnect.
   */
  missedEventsOnReconnect(reconnect: {
    connectionId?: string
    attempt?: number
  }): boolean | Promise<boolean>
  /** Notify when events are found missing while still connected. Returns an unsubscribe function. */
  onMissedEvents(listener: () => void): () => void
}

const continuityAnswerTimeoutMs = 30_000

/** Random reconnect delay in ms. A number means `[0, number]`; `0` disables jitter. */
export type ReconnectJitter = number | readonly [number, number]

/** Delay before a retry. `attempt` is one-based: 1 is the first retry. */
export type RetryDelay = number | ((attempt: number, error: Error) => number)

type FetchAttemptOutcome =
  | { kind: 'completed' }
  | { kind: 'stale' }
  | { kind: 'failed'; error: Error }

const DEFAULT_RETRIES = 3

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

interface QueryExecution<TMeta> {
  readonly serviceName: string
  readonly generation: number
  readonly listeners: Set<(state: QueryState<unknown, TMeta>) => void>
  fetchedRevision: number
  cancelRetry?: () => void
  stats?: QueryFetchStats
  followup?: FetchContext
  /** Token of the dispatch currently running (fetch or retry backoff), if any. */
  inFlight?: symbol
}

interface FetchContext {
  reason: Exclude<FetchReason, 'retry'>
  causes?: TraceCause[]
  graph?: QueryGraphRef[]
}

type LaneAuthoritativeAcceptance =
  | { handled: false }
  | { handled: true; projection: ProjectionChange | null }

export interface QueryFetchStats {
  fetchCount: number
  errorCount: number
  lastDurationMs?: number
  totalDurationMs: number
  history: QueryFetchHistoryEntry[]
}

export interface QueryFetchHistoryEntry {
  fetchId: number
  startedAt: number
  durationMs: number
  ok: boolean
  reason: FetchReason
}

export const QUERY_FETCH_HISTORY_LIMIT = 50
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

function documentVisibility(): VisibilitySource {
  return {
    isHidden: () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
    onChange: listener => {
      if (typeof document === 'undefined') return () => {}
      document.addEventListener('visibilitychange', listener)
      return () => document.removeEventListener('visibilitychange', listener)
    },
  }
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
  #connectionUnsub: (() => void) | undefined
  #visibilityUnsub: () => void
  #continuity: ContinuitySource | undefined
  #continuityUnsub: (() => void) | undefined
  // Each disconnect and reconnect starts a new cycle, superseding a pending answer.
  #connectionCycle = 0
  #continuityAnswerTimer: ClockTimer | null = null
  readonly #clock: Clock
  #retention: QueryRetention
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
  #nextQueryGeneration = 1
  #fetchRevision = 0

  #fetchEventJournal = new FetchEventJournal()

  // Scheduling owns pending work; query snapshots retain its diagnostic pending flag.
  #reconciliation: ReconcileScheduler
  #staleTime: number
  #visibility: VisibilitySource
  #hiddenAt: number | null

  #defaultSort: Record<string, number> | undefined
  #compare: ValueComparator
  #retry: number | false
  #retryDelay: RetryDelay
  #reconnectJitter: readonly [number, number]
  #reconnectSweepTimer: ClockTimer | null = null
  #reconnectQueryIds: Set<string> = new Set()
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
        getEntity: (serviceName, id) => this.#getEntity(serviceName, id),
        ingest: (serviceName, event, cause) => this.#processEvent(serviceName, event, cause),
        project: (change, immediate, cause) => this.#applyProjection(change, immediate, cause),
        settle: (settlement, publishAuthoritative, cause) => {
          // Acknowledgements protect in-flight fetches even when an overlay hides them.
          if (settlement.authoritativeEvent)
            this.#fetchEventJournal.record([settlement.authoritativeEvent])
          const projected = this.#applyProjection(settlement.projection, false, cause)
          if (!projected && settlement.authoritativeEvent && publishAuthoritative) {
            this.#appliedEventQueue.push(settlement.authoritativeEvent)
          }
        },
        flush: () => this.#processQueuedEvents(),
        release: effects => {
          if (effects.projection) this.#emitProjectionSettlement(effects.projection)
          for (const queryId of effects.queryIds) this.#reconciliation.request(queryId)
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
    this.#retry = this.#normalizeRetry(retry)
    this.#retryDelay = retryDelay
    this.#reconnectJitter = this.#normalizeReconnectJitter(reconnectJitter)
    this.#visibility = visibility ?? documentVisibility()
    this.#hiddenAt = this.#visibility.isHidden() ? this.#clock.now() : null
    this.#visibilityUnsub = this.#visibility.onChange(() => this.#visibilityChanged())
    this.#continuity = continuity
    this.#continuityUnsub = continuity?.onMissedEvents(() =>
      this.#scheduleReconnectSweep(this.#telemetry.nextTraceId(), { trigger: 'missed-events' }),
    )
    if (this.#adapter.subscribeToConnectionEvents) {
      this.#connectionUnsub = this.#adapter.subscribeToConnectionEvents(event => {
        const traceId = this.#telemetry.nextTraceId()
        switch (event.type) {
          case 'connected':
            this.#telemetry.emit({
              kind: 'connection:connected',
              ...(traceId === undefined ? {} : { traceId }),
              ...(event.transport ? { transport: event.transport } : {}),
              ...(event.connectionId ? { connectionId: event.connectionId } : {}),
            })
            break
          case 'disconnected':
            this.#telemetry.emit({
              kind: 'connection:disconnected',
              ...(traceId === undefined ? {} : { traceId }),
              ...(event.reason ? { reason: event.reason } : {}),
              reconnecting: event.reconnecting,
            })
            this.#reconnectSweepTimer?.cancel()
            this.#reconnectSweepTimer = null
            this.#nextConnectionCycle()
            break
          case 'reconnected':
            this.#telemetry.emit({
              kind: 'connection:reconnected',
              ...(traceId === undefined ? {} : { traceId }),
              ...(event.attempt === undefined ? {} : { attempt: event.attempt }),
              ...(event.transport ? { transport: event.transport } : {}),
              ...(event.connectionId ? { connectionId: event.connectionId } : {}),
            })
            this.#reconcileAfterReconnect(event, traceId)
            break
          case 'error':
            this.#telemetry.emit({
              kind: 'connection:error',
              ...(traceId === undefined ? {} : { traceId }),
              phase: event.phase,
              error: event.error,
            })
            break
          case 'reconnect-failed':
            this.#telemetry.emit({
              kind: 'connection:reconnect-failed',
              ...(traceId === undefined ? {} : { traceId }),
              ...(event.error ? { error: event.error } : {}),
            })
            break
        }
      })
    } else {
      this.#connectionUnsub = this.#adapter.subscribeToReconnect?.(() =>
        this.#reconcileAfterReconnect({}, this.#telemetry.nextTraceId()),
      )
    }
  }

  assertActive(): void {
    if (this.#disposed) throw new Error('figbird: instance has been disposed')
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#retention.dispose()
    this.#visibilityUnsub()
    this.#continuityUnsub?.()
    this.#continuityAnswerTimer?.cancel()
    this.#connectionUnsub?.()
    for (const unsubscribe of this.#realtime.values()) unsubscribe()
    this.#realtime.clear()
    this.#reconciliation.dispose()
    if (this.#reconnectSweepTimer) this.#reconnectSweepTimer.cancel()
    if (this.#eventBatchProcessingTimer) this.#eventBatchProcessingTimer.cancel()
    for (const execution of this.#executions.values()) execution.cancelRetry?.()
    this.#state.clear()
    this.#executions.clear()
    this.#reconnectQueryIds.clear()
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
      current.entities.set(key, item)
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

  /** @internal Checkpoint for distinguishing this render's fetches from cached results. */
  get fetchRevision(): number {
    return this.#fetchRevision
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
      })

      const maintenance = compileQueryMaintenance({
        desc,
        config: config as QueryConfig<unknown, unknown>,
        defaultSort: this.#defaultSort,
        compare: this.#compare,
        localOperators: locallySupportedOperators(this.#adapter, desc.serviceName),
        matcher: filters =>
          this.#resolveMatcher(desc.serviceName, config as QueryConfig<unknown, unknown>, filters),
      })

      if (!config.skip) this.#reconciliation.markPending(queryId)
      this.#transactOverService(queryId, service => {
        commitQuery(service, {
          queryId,
          desc,
          config: config as QueryConfig<unknown, unknown>,
          maintenance,
          pending: this.#reconciliation.isPending(queryId),
          state: {
            status: 'loading' as const,
            data: null,
            meta: this.#adapter.emptyMeta(),
            isFetching: !config.skip,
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

    const removeListener = this.#addListener(queryId, fn)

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
    if (!deferred) this.#reconciliation.request(queryId)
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

  /**
   * Start a fetch, or — while one is in flight — record the request as its single
   * follow-up, so a query never has two concurrent fetches whose older response
   * could win. In flight means dispatched and not yet committed: a new query reads
   * `isFetching` before its first dispatch, and a settled dispatch has committed.
   */
  #dispatch(queryId: string, context: FetchContext): void {
    const execution = this.#executions.get(queryId)
    if (execution?.inFlight && this.#getQuery(queryId)?.state.isFetching) {
      execution.followup = context
    } else {
      this.#queue(queryId, context)
    }
  }

  /** Route an event-driven refetch through cooldown and visibility handling. @internal */
  reconcile(queryId: string): void {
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
    this.#reconnectQueryIds.add(queryId)
    return () => this.#reconnectQueryIds.delete(queryId)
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

  #applyProjection(change: ProjectionChange, immediate: boolean, cause?: TraceCause): boolean {
    if (this.#disposed) return false
    const event = this.#queuedProjectionEvent(change, cause)
    if (!event) return false
    this.#eventQueue.push(event)
    if (immediate) this.#processQueuedEvents()
    return true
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
  async #queue(queryId: string, context?: FetchContext): Promise<void> {
    const fetchContext = context ?? {
      reason: 'subscription' as const,
      ...this.#causeContext('subscription'),
    }
    const graph = this.#telemetry.beginGraph(queryId, fetchContext.graph)
    this.#fetching({ queryId })
    const execution = this.#executions.get(queryId)
    if (!execution) {
      this.#telemetry.finishGraph(queryId, graph)
      return
    }
    const dispatch = Symbol('dispatch')
    execution.inFlight = dispatch

    try {
      let retryAttempt = 0
      while (true) {
        const outcome = await this.#runFetchAttempt(
          queryId,
          execution,
          {
            reason: retryAttempt === 0 ? fetchContext.reason : 'retry',
            attempt: retryAttempt,
            ...(fetchContext.causes ? { causes: fetchContext.causes } : {}),
          },
          graph,
        )
        if (outcome.kind !== 'failed') return

        const query = this.#getQuery(queryId)
        if (
          !query ||
          this.#executions.get(queryId) !== execution ||
          !this.#hasRetryOwner(queryId) ||
          !this.#shouldRetry(query, retryAttempt, outcome.error)
        ) {
          if (query && this.#executions.get(queryId) === execution) {
            this.#fetchFailed({ queryId, error: outcome.error })
          }
          return
        }

        retryAttempt++
        const configuredDelay = query.config.retryDelay ?? this.#retryDelay
        const delay = this.#resolveRetryDelay(configuredDelay, retryAttempt, outcome.error)
        await new Promise<void>(resolve => {
          const cancel = () => {
            timer.cancel()
            delete execution.cancelRetry
            resolve()
          }
          const timer = this.#clock.setTimeout(cancel, delay)
          timer.unref()
          execution.cancelRetry = cancel
        })

        if (this.#executions.get(queryId) !== execution) return
        if (!this.#hasRetryOwner(queryId)) {
          this.#fetchFailed({ queryId, error: outcome.error })
          return
        }
      }
    } finally {
      // A follow-up started from this dispatch's settlement owns the token now.
      if (execution.inFlight === dispatch) delete execution.inFlight
      this.#telemetry.finishGraph(queryId, graph)
    }
  }

  async #runFetchAttempt(
    queryId: string,
    execution: QueryExecution<TMeta>,
    context: { reason: FetchReason; attempt: number; causes?: TraceCause[] },
    graphRefs: ReadonlyMap<string, QueryGraphRef>,
  ): Promise<FetchAttemptOutcome> {
    const query = this.#getQuery(queryId)
    if (!query || this.#executions.get(queryId) !== execution) {
      return { kind: 'stale' }
    }

    const startedAt = this.#clock.now()
    const fetchId = this.#telemetry.nextFetchId()
    const trace = {
      generation: execution.generation,
      serviceName: query.desc.serviceName,
      method: query.desc.method,
      ...(query.desc.method === 'get' ? { resourceId: query.desc.resourceId } : {}),
      params: query.desc.params,
    }
    const journalCursor = this.#fetchEventJournal.begin(trace.serviceName)
    const graph = [...graphRefs.values()]
    this.#telemetry.emit({
      kind: 'fetch:start',
      timestamp: startedAt,
      serviceName: trace.serviceName,
      method: trace.method,
      queryId,
      generation: execution.generation,
      fetchId,
      reason: context.reason,
      attempt: context.attempt,
      ...(context.causes ? { causes: context.causes } : {}),
      ...(graph.length > 0 ? { graph } : {}),
      ...('resourceId' in trace ? { resourceId: trace.resourceId } : {}),
      params: trace.params,
    })

    try {
      const local = this.#tryLocalGet(query) ?? this.#selectMaterializedFind(query)
      const answered = await (local ?? this.#fetch(queryId))
      const endedAt = this.#clock.now()
      const durationMs = endedAt - startedAt
      const current = this.#getQuery(queryId)
      // A local answer is read again at commit: a materialized root that committed
      // during the await (this query still loading, so not maintained by it) would
      // otherwise be overwritten by the older answer.
      const result =
        local && current
          ? (this.#tryLocalGet(current) ?? this.#selectMaterializedFind(current) ?? answered)
          : answered
      if (current && this.#executions.get(queryId) === execution) {
        const journal = this.#fetchEventJournal.read(journalCursor)
        if (journal.overflowed) {
          this.#discardFetchedResponse(queryId)
        } else {
          const cacheCause = context.causes?.[0]
          this.#fetched({
            queryId,
            result,
            source: local ? 'cache' : 'server',
            journalEvents: journal.events,
            ...(cacheCause === undefined ? {} : { cause: cacheCause }),
          })
        }
        this.#recordFetchStats(queryId, {
          fetchId,
          startedAt,
          durationMs,
          ok: true,
          reason: context.reason,
        })
      }

      const data = result.data
      const itemCount = Array.isArray(data) ? data.length : data ? 1 : 0
      this.#telemetry.emit({
        kind: 'fetch:end',
        timestamp: endedAt,
        serviceName: trace.serviceName,
        method: trace.method,
        queryId,
        generation: execution.generation,
        fetchId,
        durationMs,
        itemCount,
        ...(graphRefs.size > 0 ? { graph: [...graphRefs.values()] } : {}),
      })
      return { kind: 'completed' }
    } catch (err) {
      const error = normalizeError(err)
      const endedAt = this.#clock.now()
      const durationMs = endedAt - startedAt
      const current = this.#getQuery(queryId)
      const isCurrent = Boolean(current && this.#executions.get(queryId) === execution)
      if (isCurrent) {
        this.#recordFetchStats(queryId, {
          fetchId,
          startedAt,
          durationMs,
          ok: false,
          reason: context.reason,
        })
      }

      this.#telemetry.emit({
        kind: 'fetch:error',
        timestamp: endedAt,
        serviceName: trace.serviceName,
        method: trace.method,
        queryId,
        generation: execution.generation,
        fetchId,
        durationMs,
        error,
        ...(graphRefs.size > 0 ? { graph: [...graphRefs.values()] } : {}),
      })
      return isCurrent ? { kind: 'failed', error } : { kind: 'stale' }
    } finally {
      this.#fetchEventJournal.end(journalCursor)
      const service = this.#state.get(trace.serviceName)
      if (service && service.queries.size === 0) {
        this.#pruneService(trace.serviceName)
      } else {
        this.#trimUnreferencedEntities(trace.serviceName)
      }
    }
  }

  #shouldRetry(query: Query<unknown, TMeta, unknown>, retryAttempt: number, error: Error): boolean {
    const retry = this.#normalizeRetry(query.config.retry ?? this.#retry)
    return (
      retry !== false && retryAttempt < retry && (this.#adapter.isRetryableError?.(error) ?? true)
    )
  }

  #normalizeRetry(retry: number | false): number | false {
    if (retry === false || !Number.isFinite(retry) || retry <= 0) return false
    return Math.floor(retry)
  }

  #hasRetryOwner(queryId: string): boolean {
    if (this.#listenerCount(queryId) > 0) return true
    const serviceName = this.#executions.get(queryId)?.serviceName
    return (
      serviceName !== undefined && this.#state.get(serviceName)?.materialized?.queryId === queryId
    )
  }

  #takeFollowupFetchContext(queryId: string): FetchContext {
    const context = this.#executions.get(queryId)?.followup ?? {
      reason: 'follow-up' as const,
      ...this.#causeContext('fetch-rebase'),
    }
    const execution = this.#executions.get(queryId)
    if (execution) delete execution.followup
    return context
  }

  #resolveRetryDelay(delay: RetryDelay, attempt: number, error: Error): number {
    return resolveRetryDelay(
      () => (typeof delay === 'function' ? delay(attempt, error) : delay),
      defaultRetryDelay(attempt),
    )
  }

  #fetch(queryId: string): Promise<StoreResponse<TMeta>> {
    const query = this.#getQuery(queryId)
    if (!query) {
      return Promise.reject(new Error('Query not found'))
    }

    const { desc, config } = query

    if (desc.method === 'get') {
      return this.#adapter.get(desc.serviceName, desc.resourceId, desc.params as TParams)
    } else {
      if (desc.page) {
        const pageSource = this.#adapter.pageSource?.(desc.serviceName)
        if (!pageSource) {
          return Promise.reject(
            new Error(`Adapter does not support native pagination for "${desc.serviceName}"`),
          )
        }
        return pageSource.find(desc.params as TParams, desc.page).then(result => {
          if (!result.pageInfo) throw new Error('Native page response is missing pageInfo')
          return result
        })
      }
      const findConfig = config as FindQueryConfig<unknown, unknown>
      if (!findConfig.allPages) return this.#adapter.find(desc.serviceName, desc.params as TParams)
      const all = this.#adapter.findAll(desc.serviceName, desc.params as TParams)
      return isCompleteSetQuery(query)
        ? all.then(result => this.#addUnlistedRows(queryId, result))
        : all
    }
  }

  /**
   * A complete-set response is read page by page, and a remove landing between offset
   * pages makes the walk step over a row, which the complete-set diff would then
   * delete service-wide. So before the response commits, the root's rows it lacks are
   * looked up by id: the ones still there join it — in sort order when the root has
   * one, appended otherwise — and only the rest read as removed. Events meanwhile land
   * in this fetch's journal like any other, and an adapter without `findByIds` keeps
   * reading every unlisted row as removed.
   */
  async #addUnlistedRows(
    queryId: string,
    result: QueryResponse<unknown[], TMeta>,
  ): Promise<QueryResponse<unknown[], TMeta>> {
    const query = this.#getQuery(queryId)
    const service = query && this.#state.get(query.desc.serviceName)
    if (!this.#adapter.findByIds || !query || !service) return result

    const listed = new Set<EntityKey>()
    for (const item of result.data) {
      const id = this.#adapter.getId(item)
      if (id !== undefined) listed.add(entityKey(id))
    }
    const unlisted = new Map<EntityKey, ItemId>()
    for (const key of query.rows.ids) {
      const entity = listed.has(key) ? undefined : service.entities.get(key)
      const id = entity === undefined ? undefined : this.#adapter.getId(entity)
      if (id !== undefined) unlisted.set(key, id)
    }
    if (unlisted.size === 0) return result

    let found: unknown[]
    try {
      found = await this.#adapter.findByIds(query.desc.serviceName, [...unlisted.values()])
    } catch {
      // The lookup only narrows removals: if the service rejects it (e.g. a strict
      // query schema without the id field), the unlisted rows read as removed, as
      // they did before it existed, rather than failing the refetch.
      return result
    }
    const data = [...result.data]
    const { compare } = query.maintenance
    for (const item of found) {
      const id = this.#adapter.getId(item)
      // A server that ignores the id filter answers with rows nobody asked about.
      if (id === undefined || !unlisted.delete(entityKey(id))) continue
      data.splice(compare ? findInsertIndex(data, item, compare) : data.length, 0, item)
    }
    return { ...result, data }
  }

  /**
   * Pending optimistic creates are readable before the server acknowledges them.
   * Otherwise, answer a get locally when the service is fully materialized (an `.all()` query
   * succeeded): the entity cache is the complete row set, so a present entity is
   * the answer with no roundtrip — realtime events, the reconnect sweep, and
   * complete-set fetch diffs keep it fresh, the same soundness argument local finds
   * rely on. Conditions (`.get(id).where(...)`) evaluate locally too when they're
   * locally decidable — same matcher, same custom-operator registry as finds.
   *
   * Falls through to the server whenever the local answer would be an *error*: a
   * missing entity or a present entity failing the predicate. Completeness makes a
   * local not-found sound in principle, but those cases are rare, a roundtrip there
   * is cheap, and the server's error carries the adapter's real error shape (which
   * apps match on) rather than a synthesized one. Non-local conditions (`$regex`),
   * `network-only`, and `.server()` reads always go out.
   */
  #tryLocalGet(
    query: Query<unknown, TMeta, unknown>,
  ): QueryResponse<unknown, TMeta | undefined> | null {
    const desc = query.desc
    if (desc.method !== 'get') return null
    // Gets with non-local conditions stored as 'server-authoritative' at
    // materialize time — never answered locally.
    if (query.maintenance.classification !== 'get') return null
    const service = this.#state.get(desc.serviceName)
    if (!service) return null
    const idKey = entityKey(desc.resourceId)
    const materializedRoot = service.materialized
      ? service.queries.get(service.materialized.queryId)
      : undefined
    const hasFreshMaterializedMember =
      materializedRoot?.state.status === 'success' &&
      materializedRoot.state.error === null &&
      !this.#reconciliation.isOwed(materializedRoot.queryId) &&
      (service.itemQueryIndex.get(idKey)?.has(materializedRoot.queryId) ?? false)
    if (
      !hasFreshMaterializedMember &&
      (!queryPolicy(query.maintenance).mergeEvents ||
        !this.#mutationExecutor.hasOptimisticCreate(desc.serviceName, desc.resourceId))
    )
      return null

    const config = query.config as GetQueryConfig<unknown, unknown>
    if (config.server) return null
    if (config.fetchPolicy === 'network-only') return null

    const entity = service.entities.get(idKey)
    if (entity === undefined) return null

    const q = queryOfParams(desc.params)
    if (q && Object.keys(q).length > 0) {
      // classification === 'get' guarantees the conditions are locally evaluable.
      if (query.maintenance.matchesLocal(entity) !== true) return null
    }

    return { data: entity } as QueryResponse<unknown, TMeta | undefined>
  }

  #materializedFindSource(query: Query<unknown, TMeta, unknown>): {
    service: ServiceState<TMeta>
    root: Query<unknown, TMeta, unknown>
    compare: NonNullable<Query<unknown, TMeta, unknown>['maintenance']['compare']>
  } | null {
    if (query.desc.method !== 'find' || query.desc.page) return null
    const service = this.#state.get(query.desc.serviceName)
    if (!service?.materialized) return null
    if (service.materialized.queryId === query.queryId) return null

    const config = query.config as FindQueryConfig<unknown, unknown>
    if (config.fetchPolicy === 'network-only') return null
    if (query.maintenance.classification === 'server-authoritative') return null
    const compare = query.maintenance.compare
    if (!compare) return null

    const root = service.queries.get(service.materialized.queryId)
    return root?.state.status === 'success' &&
      root.state.error === null &&
      !this.#reconciliation.isOwed(root.queryId)
      ? { service, root, compare }
      : null
  }

  /** Select a deterministically ordered find from a complete local service. */
  #selectMaterializedFind(
    query: Query<unknown, TMeta, unknown>,
  ): { data: unknown[]; meta: TMeta } | null {
    const source = this.#materializedFindSource(query)
    if (!source) return null
    const { service, root, compare } = source
    const config = query.config as FindQueryConfig<unknown, unknown>

    const { matchesLocal, skip: windowSkip } = query.maintenance
    const limit = windowLimit(query)
    const skip = config.allPages ? 0 : windowSkip
    const rows: unknown[] = []
    // The root owns exhaustive membership. The entity cache may also contain rows
    // discovered by sibling queries, which must not widen derived local finds.
    for (const id of root.rows.ids) {
      const entity = service.entities.get(id)
      if (entity === undefined) continue
      const match = matchesLocal(entity)
      // A row local state can't decide makes the local answer unprovable.
      if (match === 'unknown') return null
      if (match) rows.push(entity)
    }
    rows.sort(compare)
    const total = rows.length
    const data = rows.slice(skip, limit !== undefined ? skip + limit : undefined)
    // The adapter owns the meta envelope — the store only knows the window numbers.
    return {
      data,
      meta: this.#adapter.findMeta({ total, limit: limit ?? total, skip }),
    }
  }

  #reapplyMaterializedFind(
    service: ServiceState<TMeta>,
    query: Query<unknown, TMeta>,
  ): 'unavailable' | 'unchanged' | 'changed' {
    if (!queryPolicy(query.maintenance).mergeEvents || query.state.status !== 'success')
      return 'unavailable'
    const local = this.#selectMaterializedFind(query)
    if (!local) return 'unavailable'
    const previous = query.state.data
    if (
      Array.isArray(previous) &&
      previous.length === local.data.length &&
      previous.every((row, index) => row === local.data[index]) &&
      sameValue(query.state.meta, local.meta)
    )
      return 'unchanged'
    commitQuery(service, {
      ...query,
      state: { ...query.state, data: local.data, meta: local.meta },
    })
    return 'changed'
  }

  #fetching({ queryId }: { queryId: string }): void {
    this.#reconciliation.settle(queryId)
    const execution = this.#executions.get(queryId)
    if (execution) delete execution.followup
    // This is the only listener-notifying transition reachable synchronously from
    // a React render (useQuery → suspensePromise → root/relation setup → subscribe
    // → #queue → here); everything past `await #fetch` is already async. Deferring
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
    journalEvents,
    cause,
  }: {
    queryId: string
    result: StoreResponse<TMeta>
    source: 'cache' | 'server'
    journalEvents: readonly ProcessedCacheEvent[]
    cause?: TraceCause
  }): void {
    let shouldRefetch = false
    let hadEffectiveJournalEvents = false
    const eventEffects: AppliedEventEffect[] = []

    const execution = this.#executions.get(queryId)
    if (!execution) return
    const serviceName = execution.serviceName
    const touched = this.#transactOverServiceByName(serviceName, (service, touch) => {
      const query = service.queries.get(queryId)
      if (!query) return
      touch(queryId)

      const getId = this.#getIdReader(query.desc.serviceName)
      const data = result.data
      const responseItems = Array.isArray(data) ? data : data == null ? [] : [data]
      const responseMode = queryPolicy(query.maintenance).responseMode
      const rebasePlan = planFetchRebase({
        responseItems,
        journalEvents,
        getId,
        isItemStale: (current, next) => this.#adapter.isItemStale(current, next),
      })
      const fetchedProjectionEvents: QueuedEvent[] = []
      if (source === 'server' && (responseMode === 'entity' || responseMode === 'fetch-owned')) {
        for (const item of responseItems) {
          const itemId = getId(item)
          if (itemId === undefined || rebasePlan.itemIds.has(entityKey(itemId))) continue
          const accepted = this.#acceptLaneAuthoritative(
            query.desc.serviceName,
            'updated',
            item,
            'fetch',
            cause,
          )
          if (!accepted.handled || !accepted.projection) continue
          const projectionEvent = this.#queuedProjectionEvent(accepted.projection, cause)
          if (projectionEvent) fetchedProjectionEvents.push(projectionEvent)
        }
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
        fetchedAt: this.#clock.now(),
        ...(cause === undefined ? {} : { cause }),
      })
      for (const laneKey of plan.deferredMutationLaneKeys) {
        this.#mutationExecutor.deferQueryIds(laneKey, [queryId])
      }
      hadEffectiveJournalEvents = rebasePlan.events.length > 0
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
      execution.fetchedRevision = ++this.#fetchRevision
      eventEffects.push(
        ...this.#updateQueriesForEvents({
          service,
          serviceName: query.desc.serviceName,
          processedEvents: changes.map(event =>
            cause === undefined ? event : { ...event, cause },
          ),
          membershipScope: plan.completeSet ? 'all-matching' : 'visible-only',
          touch,
          excludeQueryId: queryId,
        }),
      )
      if (plan.replayEvents.length > 0) {
        replayFetchedQueryFromEvents({
          service,
          queryId,
          events: plan.replayEvents,
          touch,
          getId,
          itemAdded: meta => this.#adapter.itemAdded(meta),
          itemRemoved: meta => this.#adapter.itemRemoved(meta),
        })
      }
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

    const query = this.#getQuery(queryId)
    const service = serviceName === undefined ? undefined : this.#state.get(serviceName)
    const isMaterializedRoot = service?.materialized?.queryId === queryId
    const shouldRunFollowup = this.#listenerCount(queryId) > 0 || isMaterializedRoot
    // Re-read followup after #notify / #publishServiceEventEffects so a re-entrant
    // refetch started by a listener is not duplicated with a second concurrent #queue.
    const liveHasFollowup = this.#executions.get(queryId)?.followup !== undefined

    if (liveHasFollowup && shouldRunFollowup) {
      serverMaintainedQueriesToRefetch.delete(queryId)
      this.#dispatch(queryId, this.#takeFollowupFetchContext(queryId))
    } else if (shouldRefetch && !shouldRunFollowup) {
      if (liveHasFollowup) this.#takeFollowupFetchContext(queryId)
      if (
        !this.#disposed &&
        (!query || queryPolicy(query.maintenance).responseMode !== 'snapshot')
      ) {
        this.#reconciliation.markPending(queryId)
      }
    } else if (
      hadEffectiveJournalEvents &&
      (!query || queryPolicy(query.maintenance).responseMode !== 'snapshot')
    ) {
      // Even exact replay cannot prove every server-maintained membership/order
      // edge. One gated trailing reconciliation guarantees convergence.
      serverMaintainedQueriesToRefetch.add(queryId)
    }

    for (const id of serverMaintainedQueriesToRefetch) {
      this.#reconciliation.request(id, {
        force: id === service?.materialized?.queryId,
        ...(publishedEffects.reconcileCauses.has(id)
          ? { causes: publishedEffects.reconcileCauses.get(id)! }
          : {}),
      })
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
    this.#notify(touched)
    if (this.#disposed) return
    // Giving up leaves stale or no data, so the query still owes a reconcile: the
    // next reconnect or sweep retries it. A refusal is an answer a retry repeats.
    if (this.#adapter.isRetryableError?.(error) ?? true) {
      this.#reconciliation.markPending(queryId)
    }

    const serviceName = this.#executions.get(queryId)?.serviceName
    const isMaterializedRoot =
      serviceName !== undefined && this.#state.get(serviceName)?.materialized?.queryId === queryId
    const liveHasFollowup = this.#executions.get(queryId)?.followup !== undefined
    if (liveHasFollowup && (this.#listenerCount(queryId) > 0 || isMaterializedRoot)) {
      this.#dispatch(queryId, this.#takeFollowupFetchContext(queryId))
    } else if (shouldRefetch && !(this.#listenerCount(queryId) > 0 || isMaterializedRoot)) {
      if (liveHasFollowup) this.#takeFollowupFetchContext(queryId)
      this.#reconciliation.markPending(queryId)
    }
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
    this.#reconciliation.request(queryId, {
      force: isMaterializedRoot,
      ...this.#causeContext('fetch-rebase'),
    })
    // An immediate reconciliation has already restored isFetching=true; hidden
    // or inactive queries expose the settled state and remain pending instead.
    this.#notify(touched)
  }

  #recordFetchStats(queryId: string, entry: QueryFetchHistoryEntry): void {
    const execution = this.#executions.get(queryId)
    if (!execution) return
    const { ok, durationMs } = entry
    const current = execution.stats ?? {
      fetchCount: 0,
      errorCount: 0,
      totalDurationMs: 0,
      history: [],
    }
    execution.stats = {
      fetchCount: current.fetchCount + 1,
      errorCount: current.errorCount + (ok ? 0 : 1),
      totalDurationMs: current.totalDurationMs + durationMs,
      lastDurationMs: durationMs,
      history: [...current.history.slice(-(QUERY_FETCH_HISTORY_LIMIT - 1)), entry],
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

  #queuedProjectionEvent(change: ProjectionChange, cause?: TraceCause): QueuedEvent | null {
    const event = this.#projectionEvent(change)
    if (!event) return null
    return {
      mode: 'optimistic',
      serviceName: change.lane.serviceName,
      type: event.type,
      item: event.item,
      mutationLaneKey: change.lane.key,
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
      if (accepted.projection) this.#applyProjection(accepted.projection, false, cause)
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
        this.#eventBatchProcessingTimer.unref()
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
    return processedEvents.map(event => {
      const reconcileQueryIds = new Set<string>()
      const queryEffects = this.#telemetry.active
        ? new Map<string, 'merged' | 'reconcile'>()
        : undefined
      const selectedQueries = new Set<string>()
      for (const [queryId, query] of service.queries) {
        if (
          queryId !== excludeQueryId &&
          queryPolicy(query.maintenance).mergeEvents &&
          query.state.status === 'success' &&
          this.#materializedFindSource(query)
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
        const result = this.#reapplyMaterializedFind(service, query)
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
          for (const queryId of publishedEffects.reconcileQueryIds) {
            this.#reconciliation.request(queryId, {
              ...(publishedEffects.reconcileCauses.has(queryId)
                ? { causes: publishedEffects.reconcileCauses.get(queryId)! }
                : {}),
            })
          }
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

    for (const [queryId, request] of requests) {
      this.#reconciliation.request(queryId, {
        force: request.force,
        ...(request.causes ? { causes: request.causes } : {}),
      })
    }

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

    let selected = false
    let changed = false
    this.#transactOverService(queryId, (service, query) => {
      if (!query) return
      const result = this.#reapplyMaterializedFind(service, query)
      selected = result !== 'unavailable'
      changed = result === 'changed'
    })
    if (selected) return { kind: 'local', changed }
    return { kind: this.#visibility.isHidden() ? 'hidden' : 'network' }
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

  #visibilityChanged(): void {
    if (this.#visibility.isHidden()) {
      this.#hiddenAt ??= this.#clock.now()
      return
    }

    const hiddenAt = this.#hiddenAt
    this.#hiddenAt = null
    const now = this.#clock.now()
    const sleptPastStaleTime = hiddenAt !== null && now - hiddenAt >= this.#staleTime
    if (sleptPastStaleTime) {
      this.#markReconciliationPending(
        query => !isWithinStaleTime(query.fetchedAt, this.#staleTime, now),
      )
    }
    const reconciled = this.#reconciliation.drainHidden()
    if (!sleptPastStaleTime) return

    const queries = this.#activePendingReconciliationQueries().filter(
      query => !reconciled.has(query.queryId),
    )
    this.#refetchActiveQueries(queries, this.#telemetry.cause('visibility'))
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
      for (const query of service.queries.values()) {
        if (query.config.skip) continue
        const active = this.#listenerCount(query.queryId) > 0
        const isMaterializedRoot = query.queryId === service.materialized?.queryId
        if (active || isMaterializedRoot) {
          // `refetch()` records an in-flight follow-up, guaranteeing exactly one
          // follow-up instead of dispatching a second fetch in the same generation.
          this.refetch(query.queryId)
        } else {
          this.#reconciliation.markPending(query.queryId)
        }
      }
    }
  }

  /**
   * A reconnect owes a sweep when events may have been missed. The continuity
   * source answers that; without one every reconnect counts as missed. Either way
   * the reconciliations already owed still run.
   */
  #reconcileAfterReconnect(
    event: { connectionId?: string; attempt?: number },
    traceId: number | undefined,
  ): void {
    const cycle = this.#nextConnectionCycle()
    const continuity = this.#continuity
    if (!continuity) {
      this.#scheduleReconnectSweep(traceId)
      return
    }

    const answer = (missed: boolean): void => {
      if (this.#disposed || cycle !== this.#connectionCycle) return
      this.#nextConnectionCycle()
      this.#scheduleReconnectSweep(traceId, { missedEvents: missed })
    }
    const timer = this.#clock.setTimeout(() => answer(true), continuityAnswerTimeoutMs)
    timer.unref()
    this.#continuityAnswerTimer = timer
    const reconnect = {
      ...(event.connectionId === undefined ? {} : { connectionId: event.connectionId }),
      ...(event.attempt === undefined ? {} : { attempt: event.attempt }),
    }
    void Promise.resolve()
      .then(() => continuity.missedEventsOnReconnect(reconnect))
      .then(
        missed => missed !== false,
        () => true,
      )
      .then(answer)
  }

  /** Supersede a pending continuity answer. */
  #nextConnectionCycle(): number {
    this.#continuityAnswerTimer?.cancel()
    this.#continuityAnswerTimer = null
    return ++this.#connectionCycle
  }

  #markReconciliationPending(
    shouldMark: (query: Query<unknown, TMeta, unknown>) => boolean = () => true,
  ): void {
    for (const service of this.getState().values()) {
      if (service.materialized) {
        const root = service.queries.get(service.materialized.queryId)
        if (root && shouldMark(root)) this.#reconciliation.markPending(root.queryId)
      }
      for (const query of service.queries.values()) {
        if (query.queryId === service.materialized?.queryId) continue
        if (this.#reconcilesAfterMissedEvents(query) && shouldMark(query)) {
          this.#reconciliation.markPending(query.queryId)
        }
      }
    }
  }

  #reconcilesAfterMissedEvents(query: Query<unknown, TMeta, unknown>): boolean {
    return (
      !query.config.skip &&
      (queryPolicy(query.maintenance).responseMode !== 'snapshot' ||
        this.#reconnectQueryIds.has(query.queryId))
    )
  }

  #activePendingReconciliationQueries(): Array<{ queryId: string; force: boolean }> {
    const queryIds = new Map<string, boolean>()
    for (const service of this.getState().values()) {
      // Materialization roots reconcile even with no subscribers — every local read
      // depends on their completeness, and events may have been missed while offline.
      // A root waiting out a cooldown is owed too: forcing it here lets the trailing
      // edge fetch it, where an unforced one would park it as inactive.
      if (service.materialized) {
        const root = service.queries.get(service.materialized.queryId)
        if (root && this.#reconciliation.isOwed(root.queryId)) queryIds.set(root.queryId, true)
      }
      for (const query of service.queries.values()) {
        if (query.queryId === service.materialized?.queryId) continue
        if (
          this.#reconciliation.isPending(query.queryId) &&
          this.#reconcilesAfterMissedEvents(query) &&
          this.#listenerCount(query.queryId) > 0
        ) {
          queryIds.set(query.queryId, false)
        }
      }
    }
    return [...queryIds].map(([queryId, force]) => ({ queryId, force }))
  }

  #refetchActiveQueries(
    queries: readonly { queryId: string; force: boolean }[],
    cause?: TraceCause,
  ): void {
    for (const query of queries) {
      this.#reconciliation.request(query.queryId, {
        force: query.force,
        ...(cause === undefined ? {} : { causes: [cause] }),
      })
    }
  }

  #scheduleReconnectSweep(
    traceId: number | undefined,
    {
      missedEvents = true,
      trigger = 'reconnect',
    }: { missedEvents?: boolean; trigger?: 'reconnect' | 'missed-events' } = {},
  ): void {
    // Missed events leave every maintained query owing a reconcile. Without them,
    // only reconciliations already owed run, such as a refetch that gave up.
    if (missedEvents) this.#markReconciliationPending()
    else if (this.#activePendingReconciliationQueries().length === 0) return
    if (this.#reconnectSweepTimer) return
    const [min, max] = this.#reconnectJitter
    const delay = min === max ? min : min + Math.floor(Math.random() * (max - min + 1))
    const sweep = (phase: 'scheduled' | 'started', queryCount?: number) =>
      this.#telemetry.emit({
        kind: 'reconnect:sweep',
        ...(traceId === undefined ? {} : { traceId }),
        trigger,
        phase,
        delayMs: delay,
        ...(queryCount === undefined ? {} : { queryCount }),
      })
    const start = (): void => {
      const queries = this.#activePendingReconciliationQueries()
      sweep('started', queries.length)
      this.#refetchActiveQueries(
        queries,
        traceId === undefined ? undefined : { kind: trigger, traceId },
      )
    }
    if (delay === 0) {
      start()
      return
    }

    sweep('scheduled')
    const timer = this.#clock.setTimeout(() => {
      this.#reconnectSweepTimer = null
      start()
    }, delay)
    timer.unref()
    this.#reconnectSweepTimer = timer
  }

  #normalizeReconnectJitter(value: ReconnectJitter): readonly [number, number] {
    if (typeof value === 'number') {
      return [0, Math.max(0, value)]
    }
    const first = Math.max(0, value[0])
    const second = Math.max(0, value[1])
    return first <= second ? [first, second] : [second, first]
  }

  // Optimistic mutation support
  #getEntity(serviceName: string, id: string | number): unknown {
    const service = this.#state.get(serviceName)
    if (!service) return null
    return service.entities.get(entityKey(id)) ?? null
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
    this.#transactOverService(queryId, (service, query) => {
      if (query) {
        deleteQuery(service, queryId)
        if (service.materialized?.queryId === queryId) {
          delete service.materialized
        }
      }
    })
    this.#executions.delete(queryId)
    if (serviceName) this.#pruneService(serviceName)
  }

  #pruneService(serviceName: string): void {
    const service = this.#state.get(serviceName)
    if (service?.materialized || this.#dependencyOwners.has(serviceName)) return
    if (service) {
      const journaled = this.#fetchEventJournal.journaledItemIds(serviceName)
      const spared: EntityKey[] = []
      for (const key of service.entities.keys()) {
        if (this.#isUnreferenced(service, serviceName, key)) {
          if (journaled.has(key)) spared.push(key)
          else service.entities.delete(key)
        }
      }
      service.droppedEntityIds?.clear()
      if (spared.length > 0) this.#trimUnreferencedEntities(serviceName, spared)
      if (service.queries.size > 0 || service.entities.size > 0) return
      this.#state.delete(serviceName)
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
      if (this.#isUnreferenced(service, serviceName, key)) service.entities.delete(key)
    }
  }

  #isUnreferenced(service: ServiceState<TMeta>, serviceName: string, key: EntityKey): boolean {
    return (
      service.entities.has(key) &&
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

  #addListener<T>(queryId: string, fn: (state: QueryState<T, TMeta>) => void): () => void {
    const execution = this.#executions.get(queryId)
    if (!execution) return () => {}
    const listener = fn as (state: QueryState<unknown, TMeta>) => void
    execution.listeners.add(listener)
    return () => {
      execution.listeners.delete(listener)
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
