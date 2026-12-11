import type { Adapter } from '../adapters/adapter.js'
import type { Clock, ClockTimer } from './clock.js'
import type { TraceCause } from './events.js'
import { queryPolicy } from './queryMaintenance.js'
import type { QueryTelemetry } from './queryTelemetry.js'
import type { Query, ServiceState } from './queryTypes.js'
import type { ReconcileScheduler } from './reconcileScheduler.js'
import { isWithinStaleTime } from './staleTime.js'
import { isLocallyMaintainedAllQuery } from './windowMaintenance.js'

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

/** Random reconnect delay in ms. A number means `[0, number]`; `0` disables jitter. */
export type ReconnectJitter = number | readonly [number, number]

const continuityAnswerTimeoutMs = 30_000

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

function normalizeReconnectJitter(value: ReconnectJitter): readonly [number, number] {
  if (typeof value === 'number') {
    return [0, Math.max(0, value)]
  }
  const first = Math.max(0, value[0])
  const second = Math.max(0, value[1])
  return first <= second ? [first, second] : [second, first]
}

export interface QueryConnectionHost<TMeta extends Record<string, unknown>> {
  readonly clock: Clock
  readonly staleTime: number
  readonly telemetry: QueryTelemetry
  readonly reconciliation: ReconcileScheduler
  /** Dispatch one round of reconciles whose cause the store has already counted. */
  /** Record that a query's rows may have stopped matching the server. */
  require(queryId: string): void
  readonly adapter: Pick<
    Adapter<unknown, TMeta, unknown>,
    'subscribeToConnectionEvents' | 'subscribeToReconnect'
  >
  isDisposed(): boolean
  getState(): Map<string, ServiceState<TMeta>>
  listenerCount(queryId: string): number
  /** Events may have been missed: no cached rows vouch for others until refetched. */
  missedEvents(): void
}

/**
 * Owns transport connection events, tab visibility wakeups, continuity answers,
 * and jittered reconnect sweeps for `QueryStore`.
 */
export class QueryConnectionCoordinator<TMeta extends Record<string, unknown>> {
  readonly #host: QueryConnectionHost<TMeta>
  readonly #visibility: VisibilitySource
  readonly #visibilityUnsub: () => void
  readonly #continuity: ContinuitySource | undefined
  readonly #continuityUnsub: (() => void) | undefined
  readonly #connectionUnsub: (() => void) | undefined
  readonly #reconnectJitter: readonly [number, number]

  // Each disconnect and reconnect starts a new cycle, superseding a pending answer.
  #connectionCycle = 0
  #continuityAnswerTimer: ClockTimer | null = null
  #hiddenAt: number | null
  #reconnectSweepTimer: ClockTimer | null = null
  #reconnectQueryIds: Set<string> = new Set()

  constructor(
    host: QueryConnectionHost<TMeta>,
    options: {
      reconnectJitter: ReconnectJitter
      visibility?: VisibilitySource
      continuity?: ContinuitySource
    },
  ) {
    this.#host = host
    this.#reconnectJitter = normalizeReconnectJitter(options.reconnectJitter)
    this.#visibility = options.visibility ?? documentVisibility()
    this.#hiddenAt = this.#visibility.isHidden() ? host.clock.now() : null
    this.#continuity = options.continuity
    const visibilityUnsub = this.#visibility.onChange(() => {
      if (host.isDisposed()) return
      this.#visibilityChanged()
    })
    let continuityUnsub: (() => void) | undefined
    try {
      continuityUnsub = options.continuity?.onMissedEvents(() => {
        if (host.isDisposed()) return
        this.#scheduleReconnectSweep(host.telemetry.nextTraceId(), { trigger: 'missed-events' })
      })

      if (host.adapter.subscribeToConnectionEvents) {
        this.#connectionUnsub = host.adapter.subscribeToConnectionEvents(event => {
          if (host.isDisposed()) return
          const traceId = host.telemetry.nextTraceId()
          switch (event.type) {
            case 'connected':
              host.telemetry.emit({
                kind: 'connection:connected',
                ...(traceId === undefined ? {} : { traceId }),
                ...(event.transport ? { transport: event.transport } : {}),
                ...(event.connectionId ? { connectionId: event.connectionId } : {}),
              })
              break
            case 'disconnected':
              host.telemetry.emit({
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
              host.telemetry.emit({
                kind: 'connection:reconnected',
                ...(traceId === undefined ? {} : { traceId }),
                ...(event.attempt === undefined ? {} : { attempt: event.attempt }),
                ...(event.transport ? { transport: event.transport } : {}),
                ...(event.connectionId ? { connectionId: event.connectionId } : {}),
              })
              this.#reconcileAfterReconnect(event, traceId)
              break
            case 'error':
              host.telemetry.emit({
                kind: 'connection:error',
                ...(traceId === undefined ? {} : { traceId }),
                phase: event.phase,
                error: event.error,
              })
              break
            case 'reconnect-failed':
              host.telemetry.emit({
                kind: 'connection:reconnect-failed',
                ...(traceId === undefined ? {} : { traceId }),
                ...(event.error ? { error: event.error } : {}),
              })
              break
          }
        })
      } else {
        this.#connectionUnsub = host.adapter.subscribeToReconnect?.(() => {
          if (host.isDisposed()) return
          this.#reconcileAfterReconnect({}, host.telemetry.nextTraceId())
        })
      }
    } catch (error) {
      try {
        continuityUnsub?.()
      } catch {
        // Preserve the original setup error.
      }
      try {
        visibilityUnsub()
      } catch {
        // Preserve the original setup error.
      }
      throw error
    }
    this.#visibilityUnsub = visibilityUnsub
    this.#continuityUnsub = continuityUnsub
  }

  isHidden(): boolean {
    return this.#visibility.isHidden()
  }

  /** Keep a composite query's sentinel in the reconnect sweep while events are controller-owned. */
  registerReconnectQuery(queryId: string): () => void {
    this.#reconnectQueryIds.add(queryId)
    return () => this.#reconnectQueryIds.delete(queryId)
  }

  dispose(): void {
    this.#nextConnectionCycle()
    let firstError: unknown
    const run = (fn?: () => void) => {
      if (!fn) return
      try {
        fn()
      } catch (error) {
        firstError ??= error
      }
    }
    run(this.#visibilityUnsub)
    run(this.#continuityUnsub)
    run(this.#connectionUnsub)
    this.#reconnectSweepTimer?.cancel()
    this.#reconnectSweepTimer = null
    this.#reconnectQueryIds.clear()
    if (firstError !== undefined) throw firstError
  }

  #visibilityChanged(): void {
    if (this.#visibility.isHidden()) {
      this.#hiddenAt ??= this.#host.clock.now()
      return
    }

    const hiddenAt = this.#hiddenAt
    this.#hiddenAt = null
    const now = this.#host.clock.now()
    const sleptPastStaleTime = hiddenAt !== null && now - hiddenAt >= this.#host.staleTime
    if (sleptPastStaleTime) {
      this.#markReconciliationPending(
        query => !isWithinStaleTime(query.fetchedAt, this.#host.staleTime, now),
      )
    }
    const reconciled = this.#host.reconciliation.drainHidden()
    if (!sleptPastStaleTime) return

    const queries = this.#activePendingReconciliationQueries().filter(
      query => !reconciled.has(query.queryId),
    )
    this.#refetchActiveQueries(queries, this.#host.telemetry.cause('visibility'))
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
      if (this.#host.isDisposed() || cycle !== this.#connectionCycle) return
      this.#nextConnectionCycle()
      this.#scheduleReconnectSweep(traceId, { missedEvents: missed })
    }
    const timer = this.#host.clock.setTimeout(() => answer(true), continuityAnswerTimeoutMs)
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
    for (const service of this.#host.getState().values()) {
      if (service.materialized) {
        const root = service.queries.get(service.materialized.queryId)
        if (root && shouldMark(root)) this.#owe(root.queryId)
      }
      for (const query of service.queries.values()) {
        if (query.queryId === service.materialized?.queryId) continue
        if (this.#reconcilesAfterMissedEvents(query) && shouldMark(query)) {
          this.#owe(query.queryId)
        }
      }
    }
  }

  #owe(queryId: string): void {
    this.#host.require(queryId)
    this.#host.reconciliation.markPending(queryId)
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
    const lists = new Set<string>()
    for (const service of this.#host.getState().values()) {
      // Materialization roots reconcile even with no subscribers — every local read
      // depends on their completeness, and events may have been missed while offline.
      // A root waiting out a cooldown is owed too: forcing it here lets the trailing
      // edge fetch it, where an unforced one would park it as inactive.
      if (service.materialized) {
        const root = service.queries.get(service.materialized.queryId)
        if (root && this.#host.reconciliation.isOwed(root.queryId)) {
          queryIds.set(root.queryId, true)
          lists.add(root.queryId)
        }
      }
      for (const query of service.queries.values()) {
        if (query.queryId === service.materialized?.queryId) continue
        if (
          this.#host.reconciliation.isPending(query.queryId) &&
          this.#reconcilesAfterMissedEvents(query) &&
          this.#host.listenerCount(query.queryId) > 0
        ) {
          queryIds.set(query.queryId, false)
          if (isLocallyMaintainedAllQuery(query)) lists.add(query.queryId)
        }
      }
    }
    // Lists go first, so the reads they will answer can wait for them.
    return [...queryIds]
      .map(([queryId, force]) => ({ queryId, force }))
      .sort((a, b) => Number(lists.has(b.queryId)) - Number(lists.has(a.queryId)))
  }

  #refetchActiveQueries(
    queries: readonly { queryId: string; force: boolean }[],
    cause?: TraceCause,
  ): void {
    // Every query here is already owed, or its service was just invalidated.
    for (const query of queries) {
      this.#host.reconciliation.request(query.queryId, {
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
    if (missedEvents) {
      this.#host.missedEvents()
      this.#markReconciliationPending()
    } else if (this.#activePendingReconciliationQueries().length === 0) return
    if (this.#reconnectSweepTimer) return
    const [min, max] = this.#reconnectJitter
    const delay = min === max ? min : min + Math.floor(Math.random() * (max - min + 1))
    const sweep = (phase: 'scheduled' | 'started', queryCount?: number) =>
      this.#host.telemetry.emit({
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
    const timer = this.#host.clock.setTimeout(() => {
      this.#reconnectSweepTimer = null
      start()
    }, delay)
    timer.unref()
    this.#reconnectSweepTimer = timer
  }
}
