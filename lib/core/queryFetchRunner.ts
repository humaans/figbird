import { replicaOf } from './entityReplica.js'
import type { Adapter, QueryResponse } from '../adapters/adapter.js'
import type { Clock } from './clock.js'
import { normalizeError } from './errors.js'
import type { FetchReason, TraceCause } from './events.js'
import type { StoreResponse } from './fetchCommit.js'
import type { FetchEventJournal } from './fetchRebase.js'
import type { LocalAnswer } from './localQueryRead.js'
import type { QueryTelemetry } from './queryTelemetry.js'
import {
  entityKey,
  type EntityKey,
  type FindQueryConfig,
  type ItemId,
  type ProcessedCacheEvent,
  type Query,
  type QueryGraphRef,
  type ServiceState,
} from './queryTypes.js'
import { computeRetryDelay } from './retryDelay.js'
import { findInsertIndex } from './windowDecision.js'
import { isCompleteSetQuery } from './windowMaintenance.js'

/** Delay before a retry. `attempt` is one-based: 1 is the first retry. */
export type RetryDelay = number | ((attempt: number, error: Error) => number)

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
export const DEFAULT_RETRIES = 3

export interface FetchContext {
  reason: Exclude<FetchReason, 'retry'>
  causes?: TraceCause[]
  graph?: QueryGraphRef[]
}

export interface FetchExecution {
  readonly generation: number
  cancelRetry?: () => void
  stats?: QueryFetchStats
  followup?: FetchContext
  /** Token of the dispatch currently running (fetch or retry backoff), if any. */
  inFlight?: symbol
  /** The service's `syncSeq` read when the request now out was sent. */
  attemptSyncedAt?: number
}

type FetchAttemptOutcome =
  | { kind: 'completed' }
  | { kind: 'stale' }
  | { kind: 'failed'; error: Error }

export function normalizeRetry(retry: number | false): number | false {
  if (retry === Infinity) return Infinity
  if (retry === false || !Number.isFinite(retry) || retry <= 0) return false
  return Math.floor(retry)
}

export function appendQueryFetchStat(
  current: QueryFetchStats | undefined,
  entry: QueryFetchHistoryEntry,
): QueryFetchStats {
  const base = current ?? {
    fetchCount: 0,
    errorCount: 0,
    totalDurationMs: 0,
    history: [],
  }
  return {
    fetchCount: base.fetchCount + 1,
    errorCount: base.errorCount + (entry.ok ? 0 : 1),
    totalDurationMs: base.totalDurationMs + entry.durationMs,
    lastDurationMs: entry.durationMs,
    history: [...base.history.slice(-(QUERY_FETCH_HISTORY_LIMIT - 1)), entry],
  }
}

export interface QueryFetchRunnerHost<TParams, TMeta extends Record<string, unknown>, TQuery> {
  readonly adapter: Adapter<TParams, TMeta, TQuery>
  readonly clock: Clock
  readonly telemetry: QueryTelemetry
  readonly fetchEventJournal: FetchEventJournal
  getExecution(queryId: string): FetchExecution | undefined
  getQuery(queryId: string): Query<unknown, TMeta, unknown> | undefined
  getService(serviceName: string): ServiceState<TMeta> | undefined
  /** Someone still uses the query; an `unbounded` (`retry: Infinity`) chain asks for one still in use. */
  hasRetryOwner(queryId: string, unbounded: boolean): boolean
  causeContext(kind: TraceCause['kind']): { causes?: TraceCause[] }
  readLocal(query: Query<unknown, TMeta, unknown>, reason: FetchReason): LocalAnswer<TMeta> | null
  /** The service's coverage `seq` now: a server answer requested now is current as of it. */
  syncSeq(serviceName: string): number
  /** The service's row tick now: rows confirmed after it are newer than a request sent now. */
  rowTick(serviceName: string): number
  /** Record that a server attempt started for `queryId` at `startedAt`. */
  beginInFlight(serviceName: string, queryId: string, startedAt: number): void
  markFetching(queryId: string): void
  commitResponse(input: {
    queryId: string
    result: StoreResponse<TMeta>
    source: 'cache' | 'server'
    syncedAt: number | undefined
    sentAt: number | undefined
    localSliceKey?: string | undefined
    localFetchedAt?: number | undefined
    journalEvents: readonly ProcessedCacheEvent[]
    cause?: TraceCause
  }): void
  discardResponse(queryId: string): void
  markFailed(queryId: string, error: Error): void
  /** An attempt failed and will be retried after a backoff. */
  attemptFailed(queryId: string): void
  afterFetchAttempt(serviceName: string): void
}

/**
 * Owns single-flight fetch dispatch, follow-up coalescing, retry backoff,
 * adapter transport execution (including complete-set `findByIds` lookups),
 * journal cursor bracketing, and per-query fetch stats for `QueryStore`.
 */
export class QueryFetchRunner<
  TParams = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
  TQuery = Record<string, unknown>,
> {
  readonly #host: QueryFetchRunnerHost<TParams, TMeta, TQuery>
  readonly #retry: number | false
  readonly #retryDelay: RetryDelay

  constructor(
    host: QueryFetchRunnerHost<TParams, TMeta, TQuery>,
    options: {
      retry: number | false
      retryDelay: RetryDelay
    },
  ) {
    this.#host = host
    this.#retry = normalizeRetry(options.retry)
    this.#retryDelay = options.retryDelay
  }

  /**
   * Start a fetch, or — while one is in flight — record the request as its single
   * follow-up, so a query never has two concurrent fetches whose older response
   * could win. In flight means dispatched and not yet committed: a new query reads
   * `isFetching` before its first dispatch, and a settled dispatch has committed.
   */
  dispatch(queryId: string, context: FetchContext): void {
    const execution = this.#host.getExecution(queryId)
    if (execution?.inFlight && this.#host.getQuery(queryId)?.state.isFetching) {
      execution.followup = context
    } else {
      void this.#queue(queryId, context)
    }
  }

  takeFollowupContext(queryId: string): FetchContext {
    const execution = this.#host.getExecution(queryId)
    const context = execution?.followup ?? {
      reason: 'follow-up' as const,
      ...this.#host.causeContext('fetch-rebase'),
    }
    if (execution) delete execution.followup
    return context
  }

  async #queue(queryId: string, context: FetchContext): Promise<void> {
    const graph = this.#host.telemetry.beginGraph(queryId, context.graph)
    this.#host.markFetching(queryId)
    const execution = this.#host.getExecution(queryId)
    if (!execution) {
      this.#host.telemetry.finishGraph(queryId, graph)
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
            reason: retryAttempt === 0 ? context.reason : 'retry',
            attempt: retryAttempt,
            ...(context.causes ? { causes: context.causes } : {}),
          },
          graph,
        )
        if (outcome.kind !== 'failed') return

        const query = this.#host.getQuery(queryId)
        if (
          !query ||
          this.#host.getExecution(queryId) !== execution ||
          !this.#host.hasRetryOwner(queryId, this.#retryLimit(query) === Infinity) ||
          !this.#shouldRetry(query, retryAttempt, outcome.error)
        ) {
          if (query && this.#host.getExecution(queryId) === execution) {
            this.#host.markFailed(queryId, outcome.error)
          }
          return
        }

        // Reads waiting for this answer stop waiting while it backs off.
        this.#host.attemptFailed(queryId)
        retryAttempt++
        const configuredDelay = query.config.retryDelay ?? this.#retryDelay
        const delay = computeRetryDelay(configuredDelay, retryAttempt, outcome.error)
        await new Promise<void>(resolve => {
          const cancel = () => {
            timer.cancel()
            delete execution.cancelRetry
            resolve()
          }
          const timer = this.#host.clock.setTimeout(cancel, delay)
          execution.cancelRetry = cancel
        })

        if (this.#host.getExecution(queryId) !== execution) return
        if (!this.#host.hasRetryOwner(queryId, this.#retryLimit(query) === Infinity)) {
          this.#host.markFailed(queryId, outcome.error)
          return
        }
      }
    } finally {
      // A follow-up started from this dispatch's settlement owns the token now.
      if (execution.inFlight === dispatch) delete execution.inFlight
      this.#host.telemetry.finishGraph(queryId, graph)
    }
  }

  async #runFetchAttempt(
    queryId: string,
    execution: FetchExecution,
    context: { reason: FetchReason; attempt: number; causes?: TraceCause[] },
    graphRefs: ReadonlyMap<string, QueryGraphRef>,
  ): Promise<FetchAttemptOutcome> {
    const query = this.#host.getQuery(queryId)
    if (!query || this.#host.getExecution(queryId) !== execution) {
      return { kind: 'stale' }
    }

    const startedAt = this.#host.clock.now()
    const fetchId = this.#host.telemetry.nextFetchId()
    const trace = {
      generation: execution.generation,
      serviceName: query.desc.serviceName,
      method: query.desc.method,
      ...(query.desc.method === 'get' ? { resourceId: query.desc.resourceId } : {}),
      params: query.desc.params,
    }
    const journalCursor = this.#host.fetchEventJournal.begin(trace.serviceName)
    const graph = [...graphRefs.values()]
    this.#host.telemetry.emit({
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
      const local = this.#host.readLocal(query, context.reason)
      const syncedAt = this.#host.syncSeq(trace.serviceName)
      const sentAt = local ? undefined : this.#host.rowTick(trace.serviceName)
      if (!local) {
        execution.attemptSyncedAt = syncedAt
        this.#host.beginInFlight(trace.serviceName, queryId, syncedAt)
      }
      const answered = await (local?.response ?? this.#fetch(queryId))
      // Settled: whatever commits next must not count the request as still out.
      delete execution.attemptSyncedAt
      const endedAt = this.#host.clock.now()
      const durationMs = endedAt - startedAt
      const current = this.#host.getQuery(queryId)
      // A local answer is read again at commit: the slice it came from may have
      // changed or stopped vouching meanwhile. The re-read already reflects all
      // events and optimistic overlays in the live cache, so it skips journal replay
      // rather than double-applying them to meta.total.
      const refreshedLocal =
        local && current ? this.#host.readLocal(current, context.reason) : undefined
      if (current && this.#host.getExecution(queryId) === execution) {
        const journal = local
          ? { overflowed: false, events: [] }
          : this.#host.fetchEventJournal.read(journalCursor)
        if (journal.overflowed || (local && !refreshedLocal)) {
          this.#host.discardResponse(queryId)
        } else {
          const cacheCause = context.causes?.[0]
          this.#host.commitResponse({
            queryId,
            result: refreshedLocal?.response ?? answered,
            source: local ? 'cache' : 'server',
            syncedAt: refreshedLocal ? refreshedLocal.syncedAt : syncedAt,
            sentAt,
            localSliceKey: refreshedLocal?.sliceKey,
            localFetchedAt: refreshedLocal?.fetchedAt,
            journalEvents: journal.events,
            ...(cacheCause === undefined ? {} : { cause: cacheCause }),
          })
        }
        this.#recordFetchStats(execution, {
          fetchId,
          startedAt,
          durationMs,
          ok: true,
          reason: context.reason,
        })
      }

      const data = (refreshedLocal?.response ?? answered).data
      const itemCount = Array.isArray(data) ? data.length : data ? 1 : 0
      this.#host.telemetry.emit({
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
      delete execution.attemptSyncedAt
      const error = normalizeError(err)
      const endedAt = this.#host.clock.now()
      const durationMs = endedAt - startedAt
      const current = this.#host.getQuery(queryId)
      const isCurrent = Boolean(current && this.#host.getExecution(queryId) === execution)
      if (isCurrent) {
        this.#recordFetchStats(execution, {
          fetchId,
          startedAt,
          durationMs,
          ok: false,
          reason: context.reason,
        })
      }

      this.#host.telemetry.emit({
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
      this.#host.fetchEventJournal.end(journalCursor)
      this.#host.afterFetchAttempt(trace.serviceName)
    }
  }

  #retryLimit(query: Query<unknown, TMeta, unknown>): number | false {
    return normalizeRetry(query.config.retry ?? this.#retry)
  }

  #shouldRetry(query: Query<unknown, TMeta, unknown>, retryAttempt: number, error: Error): boolean {
    const retry = this.#retryLimit(query)
    return (
      retry !== false &&
      retryAttempt < retry &&
      (this.#host.adapter.isRetryableError?.(error) ?? true)
    )
  }

  #fetch(queryId: string): Promise<StoreResponse<TMeta>> {
    const query = this.#host.getQuery(queryId)
    if (!query) {
      return Promise.reject(new Error('Query not found'))
    }

    const { desc, config } = query

    if (desc.method === 'get') {
      return this.#host.adapter.get(desc.serviceName, desc.resourceId, desc.params as TParams)
    }
    if (desc.page) {
      const pageSource = this.#host.adapter.pageSource?.(desc.serviceName)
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
    if (!findConfig.allPages) {
      return this.#host.adapter.find(desc.serviceName, desc.params as TParams)
    }
    const all = this.#host.adapter.findAll(desc.serviceName, desc.params as TParams)
    return isCompleteSetQuery(query)
      ? all.then(result => this.#addUnlistedRows(queryId, result))
      : all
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
    const query = this.#host.getQuery(queryId)
    const service = query && this.#host.getService(query.desc.serviceName)
    if (!this.#host.adapter.findByIds || !query || !service) return result

    const listed = new Set<EntityKey>()
    for (const item of result.data) {
      const id = this.#host.adapter.getId(item)
      if (id !== undefined) listed.add(entityKey(id))
    }
    // The same rows the complete-set diff would remove: the root's own, and any
    // with a pending optimistic write, which may hide them from the root's rows.
    const replica = replicaOf(service)
    const unlisted = new Map<EntityKey, ItemId>()
    for (const key of new Set([...query.rows.ids, ...replica.overlay.keys()])) {
      const entity = listed.has(key)
        ? undefined
        : (replica.getSynced(key) ?? service.entities.get(key))
      const id = entity === undefined ? undefined : this.#host.adapter.getId(entity)
      if (id !== undefined) unlisted.set(key, id)
    }
    if (unlisted.size === 0) return result

    let found: unknown[]
    try {
      found = await this.#host.adapter.findByIds(query.desc.serviceName, [...unlisted.values()])
    } catch {
      // The lookup only narrows removals: if the service rejects it (e.g. a strict
      // query schema without the id field), the unlisted rows read as removed, as
      // they did before it existed, rather than failing the refetch.
      return result
    }
    const data = [...result.data]
    const { compare } = query.maintenance
    for (const item of found) {
      const id = this.#host.adapter.getId(item)
      // A server that ignores the id filter answers with rows nobody asked about.
      if (id === undefined || !unlisted.delete(entityKey(id))) continue
      data.splice(compare ? findInsertIndex(data, item, compare) : data.length, 0, item)
    }
    return { ...result, data }
  }

  #recordFetchStats(execution: FetchExecution, entry: QueryFetchHistoryEntry): void {
    execution.stats = appendQueryFetchStat(execution.stats, entry)
  }
}
