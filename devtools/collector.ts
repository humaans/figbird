import type {
  FigbirdEvent,
  FigbirdEvents,
  InspectedQuery,
  InspectedCacheService,
  InspectedRelationalQuery,
} from '../lib/core/figbird.js'
import { CappedBuffer } from '../lib/core/cappedBuffer.js'
import { errorDetails, errorFromDetails } from '../lib/core/errors.js'
import { now } from './format.js'
import { PayloadRetention, type PayloadHandle } from './payloadRetention.js'
import { TimelineTraceStore, type TimelineTraceSummary } from './timelineTraceStore.js'
import { EVICTED_VALUE, retainedValue, type HistoricalValue } from './historicalValue.js'

export interface FigbirdLikeForDevtools {
  events: FigbirdEvents
  inspect(): InspectedQuery[]
  inspectCache?(): InspectedCacheService[]
  inspectRelational?(): InspectedRelationalQuery[]
  subscribeToInspectionChanges?(fn: () => void): () => void
  subscribeToStateChanges?(fn: (state: unknown) => void): () => void
}

interface CollectorOptions {
  eventLimit?: number
  heartbeatMs?: number
  payloadLimit?: number
  payloadNodeLimit?: number
  queryHistoryLimit?: number
  snapshotValues?: boolean
  spanLimit?: number
  timelineLimit?: number
  writeLimit?: number
}

export interface QuerySpan {
  startAt: number
  endAt?: number
  ok?: boolean
  fetchId?: number
  reason?: string
  causeKinds?: string[]
  traceIds?: number[]
  graph?: Extract<FigbirdEvent, { kind: 'fetch:start' }>['graph']
  itemCount?: number
  durationMs?: number
  params?: HistoricalValue
  result?: HistoricalValue
  errorDetails?: HistoricalValue
}

export interface QueryRecord extends Omit<
  InspectedQuery,
  'errorCount' | 'fetchCount' | 'lastDurationMs' | 'totalDurationMs'
> {
  /** False when this row is retained history rather than a live store entry. */
  present: boolean
  /** Session total, seeded from the store when collection starts. */
  fetchCount: number
  /** Session total, seeded from the store when collection starts. */
  errorCount: number
  /** Duration of the most recently completed fetch observed in this session. */
  lastDurationMs?: number
  /** Session total, seeded from the store when collection starts. */
  totalDurationMs: number
  spans: QuerySpan[]
  realtimeSeen: number
  reconciles: number
  lastError?: {
    message: string
    at: number
    generation: number
    details?: HistoricalValue
  }
}

export interface DevtoolsEvent {
  id: number
  at: number
  wallAt: number
  event: FigbirdEvent
  payload?: HistoricalValue
}

export interface TimelineRealtimeEvent {
  at: number
  serviceName: string
  traceId?: number
  type?: Extract<FigbirdEvent, { kind: 'realtime' }>['type']
  itemId?: string | number
  payload?: HistoricalValue
}

type ConnectionFigbirdEvent = Extract<
  FigbirdEvent,
  {
    kind:
      | 'connection:connected'
      | 'connection:disconnected'
      | 'connection:reconnected'
      | 'connection:error'
      | 'connection:reconnect-failed'
  }
>

export interface TimelineConnectionEvent {
  at: number
  event: ConnectionFigbirdEvent
}

export type { TimelineTraceSummary } from './timelineTraceStore.js'

/** Custom read span recorded by the collector (linked to `queryId` when cached). */
export interface ReadSpan {
  readId: number
  queryId?: string
  serviceName: string
  method: string
  startAt: number
  endAt?: number
  durationMs?: number
  error?: string
}

export interface DevtoolsTimeline {
  startedAt: number
  /** Kept for protocol compatibility; the current table no longer needs lane state. */
  laneOrder: string[]
  realtime: TimelineRealtimeEvent[]
  connection: TimelineConnectionEvent[]
  traces: TimelineTraceSummary[]
  reads?: ReadSpan[]
  evictedCount?: number
  payloadsEvicted?: number
}

export interface WriteRecord {
  id: string
  type: 'action' | 'mutation'
  status: 'in-flight' | 'success' | 'error' | 'rollback'
  startedAt: number
  startedWallAt: number
  endedAt?: number
  durationMs?: number
  name?: string
  serviceName?: string
  method?: string
  itemId?: string | number
  optimistic?: boolean
  rolledBack?: boolean
  error?: string
  errorDetails?: HistoricalValue
  args?: HistoricalValue<readonly unknown[]>
  traceId?: number
}

export interface DevtoolsSnapshot {
  cache?: DevtoolsCacheService[]
  queries: QueryRecord[]
  relational: InspectedRelationalQuery[]
  events: DevtoolsEvent[]
  timeline: DevtoolsTimeline
  writes: WriteRecord[]
}

export interface DevtoolsCacheEntity {
  id: string
  value: unknown
  queryIds: string[]
  lastChange?: {
    at: number
    wallAt: number
    source: 'realtime' | 'mutation' | 'fetch' | 'optimistic' | 'devtools'
    traceId: number
    type: 'created' | 'updated' | 'patched' | 'removed'
  }
}

export interface DevtoolsCacheService {
  serviceName: string
  materialized?: { queryId: string; fetchedAt: number }
  entities: DevtoolsCacheEntity[]
}

export interface Collector {
  readonly eventLimit: number
  start(): void
  stop(): void
  subscribe(fn: () => void): () => void
  getSnapshot(): DevtoolsSnapshot
  clearEvents(): void
  clearTimeline(): void
  reset(): void
}

export interface RemoteCollectorFrame {
  queries?: InspectedQuery[]
  cache?: InspectedCacheService[]
  relational?: InspectedRelationalQuery[]
  events: FigbirdEvent[]
}

export interface RemoteCollector extends Collector {
  ingest(frame: RemoteCollectorFrame): void
}

type CapturedQueryState = Omit<
  InspectedQuery,
  'errorCount' | 'fetchCount' | 'lastDurationMs' | 'totalDurationMs'
>

interface QueryMetrics {
  activeSpans: Map<number, QuerySpan>
  errorCount: number
  fetchCount: number
  lastDurationMs?: number
  lastError?: QueryRecord['lastError']
  reconciles: number
  realtimeSeen: number
  spans: CappedBuffer<QuerySpan>
  totalDurationMs: number
}

interface InternalQueryRecord {
  current: CapturedQueryState | null
  lastObservedAt: number
  lastKnown: CapturedQueryState
  metrics: QueryMetrics
  serviceRealtimeBaseline: number
}

interface InternalRelationalQuery {
  inspected: InspectedRelationalQuery
  lastObservedAt: number
}

const EMPTY_SNAPSHOT: DevtoolsSnapshot = {
  cache: [],
  queries: [],
  relational: [],
  events: [],
  timeline: { startedAt: 0, laneOrder: [], realtime: [], connection: [], traces: [] },
  writes: [],
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error) {
    return String((error as { message: unknown }).message)
  }
  return String(error)
}

function payloadForRetention(event: FigbirdEvent): unknown {
  switch (event.kind) {
    case 'fetch:start':
      return event.params
    case 'realtime':
      return event.item
    case 'cache:updated':
      return { item: event.item, previousItem: event.previousItem }
    case 'mutate:start':
    case 'mutate:update':
    case 'read:start':
    case 'action:start':
      return event.args
    case 'fetch:error':
    case 'mutate:error':
    case 'read:error':
    case 'action:error':
    case 'connection:error':
      return errorDetails(event.error)
    case 'connection:reconnect-failed':
      return event.error ? errorDetails(event.error) : undefined
    default:
      return undefined
  }
}

function eventWithoutPayload(event: FigbirdEvent): FigbirdEvent {
  switch (event.kind) {
    case 'fetch:start': {
      const { params: _params, ...metadata } = event
      void _params
      return metadata
    }
    case 'realtime': {
      const { item: _item, ...metadata } = event
      void _item
      return metadata
    }
    case 'cache:updated':
      return { ...event, item: undefined, previousItem: null }
    case 'mutate:start':
    case 'read:start':
    case 'action:start': {
      const { args: _args, ...metadata } = event
      void _args
      return metadata
    }
    case 'mutate:update':
      return { ...event, args: [] }
    case 'fetch:error':
    case 'mutate:error':
    case 'read:error':
    case 'action:error':
    case 'connection:error':
      return {
        ...event,
        error: errorFromDetails(undefined, {
          name: event.error.name,
          message: event.error.message,
        }),
      }
    case 'connection:reconnect-failed':
      return event.error
        ? {
            ...event,
            error: errorFromDetails(undefined, {
              name: event.error.name,
              message: event.error.message,
            }),
          }
        : event
    default:
      return event
  }
}

function snapshotValue<T>(value: T): T {
  if (typeof structuredClone !== 'function') return value
  try {
    return structuredClone(value)
  } catch {
    return value
  }
}

function makeQueryRecord(
  row: InspectedQuery,
  serviceRealtimeBaseline: number,
  observedAt: number,
  spanLimit: number,
): InternalQueryRecord {
  const state = queryState(row)
  return {
    current: state,
    lastObservedAt: observedAt,
    lastKnown: state,
    metrics: {
      activeSpans: new Map(),
      fetchCount: row.fetchCount,
      errorCount: row.errorCount,
      ...(row.lastDurationMs !== undefined ? { lastDurationMs: row.lastDurationMs } : {}),
      totalDurationMs: row.totalDurationMs,
      spans: new CappedBuffer(spanLimit),
      realtimeSeen: 0,
      reconciles: 0,
    },
    serviceRealtimeBaseline,
  }
}

function makePlaceholderQueryState(
  queryId: string,
  serviceName: string,
  method: 'find' | 'get',
  generation: number,
  resourceId?: string | number,
): CapturedQueryState {
  return {
    queryId,
    generation,
    serviceName,
    method,
    ...(resourceId !== undefined ? { resourceId } : {}),
    query: undefined,
    classification: method === 'get' ? 'get' : 'server-authoritative',
    status: 'loading',
    isFetching: true,
    itemCount: 0,
    fetchedAt: undefined,
    subscriberCount: 0,
  }
}

function makePlaceholderQueryRecord(
  state: CapturedQueryState,
  serviceRealtimeBaseline: number,
  observedAt: number,
  present: boolean,
  spanLimit: number,
): InternalQueryRecord {
  return {
    current: present ? state : null,
    lastKnown: state,
    lastObservedAt: observedAt,
    metrics: {
      activeSpans: new Map(),
      fetchCount: 0,
      errorCount: 0,
      totalDurationMs: 0,
      spans: new CappedBuffer(spanLimit),
      realtimeSeen: 0,
      reconciles: 0,
    },
    serviceRealtimeBaseline,
  }
}

function queryState({
  errorCount: _errorCount,
  fetchCount: _fetchCount,
  lastDurationMs: _lastDurationMs,
  totalDurationMs: _totalDurationMs,
  ...state
}: InspectedQuery): CapturedQueryState {
  return state
}

function toPublicQueryRecord(record: InternalQueryRecord): QueryRecord {
  const state =
    record.current ??
    ({
      ...record.lastKnown,
      isFetching: false,
      subscriberCount: 0,
    } satisfies CapturedQueryState)
  const { metrics } = record
  return {
    ...state,
    present: record.current !== null,
    fetchCount: metrics.fetchCount,
    errorCount: metrics.errorCount,
    ...(metrics.lastDurationMs !== undefined ? { lastDurationMs: metrics.lastDurationMs } : {}),
    totalDurationMs: metrics.totalDurationMs,
    spans: [...metrics.spans.toArray(), ...metrics.activeSpans.values()]
      .map(span => ({ ...span }))
      .sort((a, b) => a.startAt - b.startAt),
    realtimeSeen: metrics.realtimeSeen,
    reconciles: metrics.reconciles,
    ...(metrics.lastError ? { lastError: metrics.lastError } : {}),
  }
}

export function createCollector(
  figbird: FigbirdLikeForDevtools,
  options: CollectorOptions = {},
): Collector {
  return new FigbirdCollector(figbird, resolveCollectorOptions(options))
}

export function createRemoteCollector(options: CollectorOptions = {}): RemoteCollector {
  return new FigbirdCollector(
    null,
    resolveCollectorOptions(options, {
      heartbeatMs: 0,
      snapshotValues: false,
    }),
  )
}

function resolveCollectorOptions(
  options: CollectorOptions,
  overrides: Partial<Pick<ResolvedCollectorOptions, 'heartbeatMs' | 'snapshotValues'>> = {},
): ResolvedCollectorOptions {
  return {
    eventLimit: options.eventLimit ?? 5_000,
    heartbeatMs: overrides.heartbeatMs ?? options.heartbeatMs ?? 5_000,
    payloadLimit: options.payloadLimit ?? 200,
    payloadNodeLimit: options.payloadNodeLimit ?? 20_000,
    queryHistoryLimit: options.queryHistoryLimit ?? 250,
    snapshotValues: overrides.snapshotValues ?? options.snapshotValues ?? true,
    spanLimit: options.spanLimit ?? 50,
    timelineLimit: options.timelineLimit ?? 2_000,
    writeLimit: options.writeLimit ?? 250,
  }
}

interface ResolvedCollectorOptions {
  eventLimit: number
  heartbeatMs: number
  payloadLimit: number
  payloadNodeLimit: number
  queryHistoryLimit: number
  snapshotValues: boolean
  spanLimit: number
  timelineLimit: number
  writeLimit: number
}

type FetchEvent = Extract<FigbirdEvent, { kind: 'fetch:start' | 'fetch:end' | 'fetch:error' }>

type FetchTerminalEvent = Extract<FetchEvent, { kind: 'fetch:end' | 'fetch:error' }>

const MAX_ACTIVE_FETCH_MS = 10 * 60_000

type TimelineEvictionCandidate =
  | { at: number; kind: 'span'; record: InternalQueryRecord }
  | { at: number; kind: 'realtime' }
  | { at: number; kind: 'connection' }
  | { at: number; kind: 'write'; id: string }
  | { at: number; kind: 'read'; id: number }

class FigbirdCollector implements Collector {
  #figbird: FigbirdLikeForDevtools | null
  #remoteQueries: InspectedQuery[] = []
  #remoteCache: InspectedCacheService[] = []
  #remoteRelational: InspectedRelationalQuery[] = []
  #heartbeatMs: number
  #queryHistoryLimit: number
  #snapshotValues: boolean
  #spanLimit: number
  #timelineLimit: number
  #writeLimit: number
  #started = false
  #dirty = true
  #queriesDirty = true
  #relationalDirty = true
  #cacheDirty = true
  #notificationScheduled = false
  #eventUnsub: (() => void) | null = null
  #heartbeat: ReturnType<typeof setInterval> | null = null
  #stateUnsub: (() => void) | null = null
  #listeners: Set<() => void> = new Set()
  #snapshot: DevtoolsSnapshot = EMPTY_SNAPSHOT

  #queries: Map<string, InternalQueryRecord> = new Map()
  #relational: Map<string, InternalRelationalQuery> = new Map()
  #cache: DevtoolsCacheService[] = []
  #events: CappedBuffer<DevtoolsEvent>
  #timelineRealtime: CappedBuffer<TimelineRealtimeEvent>
  #timelineConnection: CappedBuffer<TimelineConnectionEvent>
  #reads = new Map<number, ReadSpan>()
  #timelineTraces = new TimelineTraceStore()
  #wallClockOffset = now() - Date.now()
  #timelineStartedAt = Date.now() + this.#wallClockOffset
  #timelineEvictedCount = 0
  #timelinePayloadsEvicted = 0
  #nextEventId = 1
  #realtimeByService: Map<string, number> = new Map()
  #writes: Map<string, WriteRecord> = new Map()
  #cacheProvenance = new Map<string, NonNullable<DevtoolsCacheEntity['lastChange']>>()
  #fetchTraces = new Map<number, { reason?: string; traceIds: number[]; startedAt: number }>()
  #payloads: PayloadRetention
  #eventPayloadHandles = new WeakMap<DevtoolsEvent, PayloadHandle>()
  #realtimePayloadHandles = new WeakMap<TimelineRealtimeEvent, PayloadHandle>()
  #spanPayloadHandles = new WeakMap<QuerySpan, PayloadHandle[]>()
  #queryErrorPayloadHandles = new Map<string, PayloadHandle>()
  #writePayloadHandles = new Map<string, PayloadHandle[]>()

  readonly eventLimit: number

  constructor(figbird: FigbirdLikeForDevtools | null, options: ResolvedCollectorOptions) {
    this.#figbird = figbird
    this.#heartbeatMs = options.heartbeatMs
    this.#queryHistoryLimit = options.queryHistoryLimit
    this.#snapshotValues = options.snapshotValues
    this.#spanLimit = options.spanLimit
    this.#timelineLimit = options.timelineLimit
    this.#writeLimit = options.writeLimit
    this.eventLimit = options.eventLimit
    this.#events = new CappedBuffer(options.eventLimit)
    this.#timelineRealtime = new CappedBuffer(options.eventLimit)
    this.#timelineConnection = new CappedBuffer(options.eventLimit)
    this.#payloads = new PayloadRetention(options.payloadLimit, options.payloadNodeLimit)
  }

  start(): void {
    if (this.#started) return
    this.#started = true
    this.#refreshQueries()
    this.#refreshRelational()
    this.#refreshCache()
    this.#queriesDirty = false
    this.#relationalDirty = false
    this.#cacheDirty = false
    this.#eventUnsub =
      this.#figbird?.events.subscribe(event => {
        this.#recordEvent(event)
        this.#scheduleNotify()
      }) ?? null
    this.#stateUnsub =
      (
        this.#figbird?.subscribeToInspectionChanges?.bind(this.#figbird) ??
        this.#figbird?.subscribeToStateChanges?.bind(this.#figbird)
      )?.(() => {
        this.#markSourceStateDirty()
        this.#scheduleNotify()
      }) ?? null
    if (this.#heartbeatMs > 0) {
      this.#heartbeat = setInterval(() => {
        if (!this.#stateUnsub) this.#markSourceStateDirty()
        this.#scheduleNotify()
      }, this.#heartbeatMs)
    }
    this.#scheduleNotify()
  }

  stop(): void {
    this.#eventUnsub?.()
    this.#stateUnsub?.()
    if (this.#heartbeat) clearInterval(this.#heartbeat)
    this.#eventUnsub = null
    this.#heartbeat = null
    this.#stateUnsub = null
    this.#started = false
  }

  subscribe(fn: () => void): () => void {
    this.#listeners.add(fn)
    return () => {
      this.#listeners.delete(fn)
    }
  }

  ingest(frame: RemoteCollectorFrame): void {
    if (this.#figbird) throw new Error('Only remote collectors accept bridge frames')
    if (frame.queries) {
      this.#remoteQueries = frame.queries
      this.#queriesDirty = true
    }
    if (frame.cache) {
      this.#remoteCache = frame.cache
      this.#cacheDirty = true
    }
    if (frame.relational) {
      this.#remoteRelational = frame.relational
      this.#relationalDirty = true
    }
    // A frame's queries are read after its events happened, so they already count them.
    const frameQueryIds = new Set(frame.queries?.map(query => query.queryId))
    for (const event of frame.events) this.#recordEvent(event, false, frameQueryIds)
    if (frame.events.length > 0) this.#trimTimeline()
    this.#scheduleNotify()
  }

  getSnapshot(): DevtoolsSnapshot {
    if (!this.#dirty) return this.#snapshot
    this.#trimTimeline()
    if (this.#queriesDirty) {
      this.#refreshQueries()
      this.#queriesDirty = false
    }
    if (this.#relationalDirty) {
      this.#refreshRelational()
      this.#relationalDirty = false
    }
    if (this.#cacheDirty) {
      this.#refreshCache()
      this.#cacheDirty = false
    }
    const queries = Array.from(this.#queries.values())
      .map(record => toPublicQueryRecord(record))
      .sort((a, b) => {
        const active = Number(b.subscriberCount > 0) - Number(a.subscriberCount > 0)
        if (active !== 0) return active
        const subscribers = b.subscriberCount - a.subscriberCount
        if (subscribers !== 0) return subscribers
        return `${a.serviceName}:${a.queryId}`.localeCompare(`${b.serviceName}:${b.queryId}`)
      })
    const writes = Array.from(this.#writes.values()).sort((a, b) => a.startedAt - b.startedAt)
    this.#snapshot = {
      cache: this.#cache,
      queries,
      relational: [...this.#relational.values()].map(record => record.inspected),
      events: this.#events.toArray().map(item => ({ ...item })),
      timeline: {
        startedAt: this.#timelineStartedAt,
        laneOrder: [],
        realtime: this.#timelineRealtime.toArray().map(item => ({ ...item })),
        connection: this.#timelineConnection.toArray(),
        traces: this.#timelineTraces.snapshot(),
        reads: [...this.#reads.values()].map(read => ({ ...read })),
        evictedCount: this.#timelineEvictedCount,
        payloadsEvicted: this.#timelinePayloadsEvicted,
      },
      writes,
    }
    this.#dirty = false
    return this.#snapshot
  }

  clearEvents(): void {
    for (const item of this.#events.toArray()) {
      this.#payloads.release(this.#eventPayloadHandles.get(item))
    }
    this.#events.clear()
    this.#scheduleNotify()
  }

  clearTimeline(): void {
    for (const item of this.#timelineRealtime.toArray()) {
      this.#payloads.release(this.#realtimePayloadHandles.get(item))
    }
    this.#timelineRealtime.clear()
    this.#timelineConnection.clear()
    this.#timelineTraces.clear()
    this.#clearSettledWrites()
    this.#timelineStartedAt = Date.now() + this.#wallClockOffset
    for (const [id, read] of this.#reads) {
      if (read.endAt !== undefined) this.#reads.delete(id)
      else this.#reads.set(id, { ...read, startAt: this.#timelineStartedAt })
    }
    this.#timelineEvictedCount = 0
    this.#timelinePayloadsEvicted = 0
    for (const record of this.#queries.values()) {
      for (const span of record.metrics.spans.toArray()) this.#releaseSpanPayloads(span)
    }
    for (const record of this.#queries.values()) {
      record.metrics.spans.clear()
      for (const span of record.metrics.activeSpans.values()) {
        span.startAt = this.#timelineStartedAt
      }
    }
    this.#scheduleNotify()
  }

  reset(): void {
    this.#queries.clear()
    this.#relational.clear()
    this.#cache = []
    this.#events.clear()
    this.#timelineRealtime.clear()
    this.#timelineConnection.clear()
    this.#timelineTraces.clear()
    this.#timelineStartedAt = Date.now() + this.#wallClockOffset
    this.#timelineEvictedCount = 0
    this.#timelinePayloadsEvicted = 0
    this.#nextEventId = 1
    this.#realtimeByService.clear()
    this.#writes.clear()
    this.#reads.clear()
    this.#cacheProvenance.clear()
    this.#fetchTraces.clear()
    this.#remoteQueries = []
    this.#remoteCache = []
    this.#remoteRelational = []
    this.#markSourceStateDirty()
    this.#payloads.clear()
    this.#queryErrorPayloadHandles.clear()
    this.#writePayloadHandles.clear()
    this.#scheduleNotify()
  }

  #markSourceStateDirty(): void {
    this.#queriesDirty = true
    this.#relationalDirty = true
    this.#cacheDirty = true
  }

  #captureValue<T>(value: T): T {
    return this.#snapshotValues ? snapshotValue(value) : value
  }

  #scheduleNotify(): void {
    this.#dirty = true
    if (this.#notificationScheduled) return
    this.#notificationScheduled = true
    const flush = () => {
      this.#notificationScheduled = false
      for (const listener of this.#listeners) {
        listener()
      }
    }
    queueMicrotask(flush)
  }

  #clearSettledWrites(): void {
    for (const [id, write] of this.#writes) {
      if (write.status === 'in-flight') continue
      this.#releaseWritePayloads(id)
      this.#writes.delete(id)
    }
  }

  #recordEvent(event: FigbirdEvent, trim = true, frameQueryIds?: ReadonlySet<string>): void {
    const wallAt = event.timestamp ?? Date.now()
    const at = wallAt + this.#wallClockOffset
    const capturedEvent = this.#captureEvent(event)
    const captured: DevtoolsEvent = {
      id: this.#nextEventId++,
      at,
      wallAt,
      event: capturedEvent,
    }
    const evictedEvent = this.#events.push(captured)
    if (evictedEvent) {
      this.#payloads.release(this.#eventPayloadHandles.get(evictedEvent))
    }

    switch (capturedEvent.kind) {
      case 'read:start':
      case 'read:end':
      case 'read:error': {
        const previous = this.#reads.get(capturedEvent.readId)
        const base = previous ?? {
          readId: capturedEvent.readId,
          ...(capturedEvent.queryId === undefined ? {} : { queryId: capturedEvent.queryId }),
          serviceName: capturedEvent.serviceName,
          method: capturedEvent.method,
          startAt:
            capturedEvent.kind === 'read:start'
              ? at
              : Math.max(at - capturedEvent.durationMs, this.#timelineStartedAt),
        }
        this.#reads.set(
          capturedEvent.readId,
          capturedEvent.kind === 'read:start'
            ? base
            : {
                ...base,
                endAt: Math.max(base.startAt, at),
                durationMs: capturedEvent.durationMs,
                ...(capturedEvent.kind === 'read:error'
                  ? { error: capturedEvent.error.message }
                  : {}),
              },
        )
        if (capturedEvent.kind === 'read:error' && capturedEvent.queryId !== undefined) {
          if (!this.#queries.has(capturedEvent.queryId) && (this.#figbird || this.#queriesDirty)) {
            this.#refreshQueries()
            this.#queriesDirty = false
          }
          let record = this.#queries.get(capturedEvent.queryId)
          if (!record) {
            const placeholder: CapturedQueryState = {
              queryId: capturedEvent.queryId,
              generation: 1,
              serviceName: capturedEvent.serviceName,
              method: capturedEvent.method,
              custom: true,
              query: undefined,
              classification: 'custom',
              classificationReasons: [{ code: 'custom-method' }],
              realtimeStrategy: 'manual',
              status: 'error',
              isFetching: false,
              itemCount: 0,
              fetchedAt: undefined,
              subscriberCount: 0,
            }
            record = makePlaceholderQueryRecord(
              placeholder,
              this.#realtimeByService.get(capturedEvent.serviceName) ?? 0,
              at,
              false,
              this.#spanLimit,
            )
            this.#queries.set(capturedEvent.queryId, record)
          }
          record.lastObservedAt = at
          // A query in the same remote frame carries its state and counts from
          // CustomQueryRef.inspect(). Otherwise this event is all there is: the query
          // was dropped when it failed, or the frame brought no queries.
          const carriedByFrame = frameQueryIds?.has(capturedEvent.queryId) ?? false
          if (record.lastKnown.status === 'loading') {
            record.lastKnown = { ...record.lastKnown, status: 'error', isFetching: false }
            if (record.current !== null && !carriedByFrame) record.current = record.lastKnown
          } else if (!carriedByFrame && record.lastKnown.isFetching) {
            record.lastKnown = { ...record.lastKnown, isFetching: false }
            if (record.current !== null) record.current = record.lastKnown
          }
          if (!carriedByFrame) {
            record.metrics.fetchCount += 1
            record.metrics.errorCount += 1
            record.metrics.totalDurationMs += capturedEvent.durationMs
            record.metrics.lastDurationMs = capturedEvent.durationMs
          }
          const capturedErrorDetails = this.#captureValue(errorDetails(capturedEvent.error))
          record.metrics.lastError = {
            message: errorMessage(capturedEvent.error),
            at,
            generation: record.lastKnown.generation,
            ...(capturedErrorDetails === undefined
              ? {}
              : { details: retainedValue(capturedErrorDetails) }),
          }
          if (capturedErrorDetails !== undefined) {
            this.#retainQueryError(capturedEvent.queryId, record.metrics, capturedErrorDetails, at)
          } else {
            this.#payloads.release(this.#queryErrorPayloadHandles.get(capturedEvent.queryId))
            this.#queryErrorPayloadHandles.delete(capturedEvent.queryId)
          }
        }
        break
      }
      case 'fetch:start':
        this.#recordFetchStart(capturedEvent, at)
        this.#timelineTraces.recordFetch(capturedEvent.causes)
        break
      case 'fetch:end':
      case 'fetch:error':
        this.#finishFetch(capturedEvent, at)
        break
      case 'realtime':
        {
          const timelineItem: TimelineRealtimeEvent = {
            at,
            serviceName: capturedEvent.serviceName,
            type: capturedEvent.type,
            ...(capturedEvent.itemId === undefined ? {} : { itemId: capturedEvent.itemId }),
            ...(capturedEvent.traceId === undefined ? {} : { traceId: capturedEvent.traceId }),
            ...(capturedEvent.item === undefined
              ? {}
              : { payload: retainedValue(capturedEvent.item) }),
          }
          this.#retainRealtimePayload(timelineItem)
          const evictedRealtime = this.#timelineRealtime.push(timelineItem)
          if (evictedRealtime) {
            this.#payloads.release(this.#realtimePayloadHandles.get(evictedRealtime))
            this.#timelineEvictedCount++
          }
        }
        this.#realtimeByService.set(
          capturedEvent.serviceName,
          (this.#realtimeByService.get(capturedEvent.serviceName) ?? 0) + 1,
        )
        break
      case 'connection:connected':
      case 'connection:disconnected':
      case 'connection:reconnected':
      case 'connection:error':
      case 'connection:reconnect-failed':
        if (
          this.#timelineConnection.push({
            at,
            event: this.#captureConnectionEvent(capturedEvent),
          })
        ) {
          this.#timelineEvictedCount++
        }
        break
      case 'cache:updated':
        if (this.#figbird) this.#markSourceStateDirty()
        else this.#cacheDirty = true
        if (capturedEvent.traceId !== undefined) {
          const traceId = capturedEvent.traceId
          this.#timelineTraces.recordCacheUpdate(traceId, capturedEvent.queryEffects)
          this.#cacheProvenance.set(
            `${capturedEvent.serviceName}:${String(capturedEvent.itemId)}`,
            {
              at,
              wallAt,
              source: capturedEvent.source,
              traceId: capturedEvent.traceId,
              type: capturedEvent.type,
            },
          )
        }
        break
      case 'reconnect:sweep':
        if (capturedEvent.traceId !== undefined) {
          this.#timelineTraces.recordSweep(capturedEvent.traceId, capturedEvent.queryCount)
        }
        break
      case 'reconcile:started':
        {
          const record = this.#queries.get(capturedEvent.queryId)
          if (record) record.metrics.reconciles++
        }
        break
      case 'mutate:start':
      case 'mutate:update':
      case 'mutate:end':
      case 'mutate:error':
      case 'mutate:rollback':
        this.#recordMutation(
          event as Extract<
            FigbirdEvent,
            {
              kind:
                | 'mutate:start'
                | 'mutate:update'
                | 'mutate:end'
                | 'mutate:error'
                | 'mutate:rollback'
            }
          >,
          at,
        )
        if (
          (event.kind === 'mutate:start' || event.kind === 'mutate:update') &&
          event.args !== undefined
        ) {
          this.#retainWriteArgs(`mutation:${event.mutationId}`)
        }
        break
      case 'action:start':
      case 'action:end':
      case 'action:error':
        this.#recordAction(
          event as Extract<FigbirdEvent, { kind: 'action:start' | 'action:end' | 'action:error' }>,
          at,
        )
        if (event.kind === 'action:start' && event.args !== undefined) {
          this.#retainWriteArgs(`action:${event.actionId}`)
        }
        break
    }
    this.#retainEventPayload(captured)
    if (trim) this.#trimTimeline()
  }

  #refreshQueries(): void {
    const observedAt = now()
    const observedQueryIds = new Set<string>()
    for (const row of this.#inspectQueries()) {
      observedQueryIds.add(row.queryId)
      const serviceRealtime = this.#realtimeByService.get(row.serviceName) ?? 0
      const existing = this.#queries.get(row.queryId)
      const capturedRow = {
        ...row,
        query: this.#captureValue(row.query),
        ...(row.data === undefined ? {} : { data: this.#captureValue(row.data) }),
      }
      const capturedState = queryState(capturedRow)
      const record =
        existing ?? makeQueryRecord(capturedRow, serviceRealtime, observedAt, this.#spanLimit)

      if (existing && existing.lastKnown.generation === row.generation && row.subscriberCount > 0) {
        record.metrics.realtimeSeen += Math.max(0, serviceRealtime - record.serviceRealtimeBaseline)
      }
      if (row.custom) {
        record.metrics.fetchCount = row.fetchCount
        record.metrics.errorCount = row.errorCount
        record.metrics.totalDurationMs = row.totalDurationMs
        if (row.lastDurationMs !== undefined) record.metrics.lastDurationMs = row.lastDurationMs
      }
      record.current = capturedState
      record.lastKnown = capturedState
      record.lastObservedAt = observedAt
      record.serviceRealtimeBaseline = serviceRealtime
      this.#queries.set(row.queryId, record)
    }
    for (const record of this.#queries.values()) {
      if (observedQueryIds.has(record.lastKnown.queryId)) continue
      record.current = null
      if (record.lastKnown.data !== undefined) {
        const { data: _data, ...metadata } = record.lastKnown
        void _data
        record.lastKnown = metadata
      }
      record.serviceRealtimeBaseline =
        this.#realtimeByService.get(record.lastKnown.serviceName) ?? 0
    }
    this.#trimQueries(observedQueryIds)
  }

  #trimQueries(observedQueryIds: ReadonlySet<string>): void {
    if (this.#queries.size <= this.#queryHistoryLimit) return
    const removable = [...this.#queries.values()]
      .filter(record => !observedQueryIds.has(record.lastKnown.queryId))
      .sort((a, b) => a.lastObservedAt - b.lastObservedAt)
    for (const record of removable) {
      if (this.#queries.size <= this.#queryHistoryLimit) break
      for (const span of record.metrics.spans.toArray()) this.#releaseSpanPayloads(span)
      for (const span of record.metrics.activeSpans.values()) this.#releaseSpanPayloads(span)
      const queryId = record.lastKnown.queryId
      this.#payloads.release(this.#queryErrorPayloadHandles.get(queryId))
      this.#queryErrorPayloadHandles.delete(queryId)
      this.#queries.delete(queryId)
    }
  }

  #refreshRelational(): void {
    const observedAt = now()
    const current = this.#inspectRelational()
    const observedKeys = new Set<string>()
    for (const inspected of current) {
      observedKeys.add(inspected.key)
      this.#relational.set(inspected.key, {
        inspected: this.#captureValue(inspected),
        lastObservedAt: observedAt,
      })
    }
    for (const record of this.#relational.values()) {
      if (observedKeys.has(record.inspected.key) || record.inspected.data === undefined) continue
      const { data: _data, ...metadata } = record.inspected
      void _data
      record.inspected = metadata
    }
    if (this.#relational.size <= this.#queryHistoryLimit) return
    const removable = [...this.#relational.values()]
      .filter(record => !observedKeys.has(record.inspected.key))
      .sort((a, b) => a.lastObservedAt - b.lastObservedAt)
    for (const record of removable) {
      if (this.#relational.size <= this.#queryHistoryLimit) break
      this.#relational.delete(record.inspected.key)
    }
  }

  #refreshCache(): void {
    const inspectedCache = this.#inspectCache()
    const liveCacheKeys = new Set<string>()
    this.#cache = inspectedCache.map(service => ({
      ...service,
      entities: service.entities.map(entity => {
        const key = `${service.serviceName}:${entity.id}`
        liveCacheKeys.add(key)
        return {
          ...entity,
          value: this.#captureValue(entity.value),
          ...(this.#cacheProvenance.has(key)
            ? { lastChange: this.#cacheProvenance.get(key)! }
            : {}),
        }
      }),
    }))
    for (const key of this.#cacheProvenance.keys()) {
      if (!liveCacheKeys.has(key)) this.#cacheProvenance.delete(key)
    }
  }

  #recordFetchStart(event: Extract<FetchEvent, { kind: 'fetch:start' }>, at: number): void {
    const record = this.#ensureFetchRecord(event, at, true)
    if (record.current?.generation !== event.generation) return
    if (event.fetchId !== undefined) {
      const traceIds = event.causes?.map(cause => cause.traceId) ?? []
      this.#fetchTraces.set(event.fetchId, {
        ...(event.reason ? { reason: event.reason } : {}),
        ...(event.causes && event.causes.length > 0
          ? { causeKinds: event.causes.map(cause => cause.kind) }
          : {}),
        traceIds,
        startedAt: at,
      })
      const span: QuerySpan = {
        startAt: Math.max(at, this.#timelineStartedAt),
        fetchId: event.fetchId,
        ...(event.reason ? { reason: event.reason } : {}),
        ...(traceIds.length > 0 ? { traceIds } : {}),
        ...(event.graph && event.graph.length > 0 ? { graph: event.graph } : {}),
        ...(event.params === undefined ? {} : { params: retainedValue(event.params) }),
      }
      if (event.params !== undefined) {
        this.#retainSpanPayload(span, event.params, () => {
          span.params = EVICTED_VALUE
        })
      }
      const replaced = record.metrics.activeSpans.get(event.fetchId)
      if (replaced) this.#releaseSpanPayloads(replaced)
      record.metrics.activeSpans.set(event.fetchId, span)
    }
    const current = {
      ...record.current,
      status: record.current.status === 'success' ? ('success' as const) : ('loading' as const),
      isFetching: true,
    }
    record.current = current
    record.lastKnown = current
  }

  #ensureFetchRecord(event: FetchEvent, at: number, present: boolean): InternalQueryRecord {
    const existing = this.#queries.get(event.queryId)
    if (existing) {
      existing.lastObservedAt = at
      if (
        event.generation > existing.lastKnown.generation &&
        (present || existing.current === null)
      ) {
        const state = makePlaceholderQueryState(
          event.queryId,
          event.serviceName,
          event.method,
          event.generation,
          'resourceId' in event ? event.resourceId : undefined,
        )
        existing.current = present ? state : null
        existing.lastKnown = state
        existing.serviceRealtimeBaseline = this.#realtimeByService.get(event.serviceName) ?? 0
      } else if (
        present &&
        event.generation === existing.lastKnown.generation &&
        existing.current === null
      ) {
        existing.current = existing.lastKnown
      }
      return existing
    }
    const state = makePlaceholderQueryState(
      event.queryId,
      event.serviceName,
      event.method,
      event.generation,
      'resourceId' in event ? event.resourceId : undefined,
    )
    const record = makePlaceholderQueryRecord(
      state,
      this.#realtimeByService.get(event.serviceName) ?? 0,
      at,
      present,
      this.#spanLimit,
    )
    this.#queries.set(event.queryId, record)
    return record
  }

  #finishFetch(event: FetchTerminalEvent, at: number): void {
    const record = this.#ensureFetchRecord(event, at, false)
    const { metrics } = record
    const ok = event.kind === 'fetch:end'
    metrics.fetchCount++
    metrics.totalDurationMs += event.durationMs
    metrics.lastDurationMs = event.durationMs
    const capturedErrorDetails = ok ? undefined : this.#captureValue(errorDetails(event.error))
    if (!ok) {
      metrics.errorCount++
      metrics.lastError = {
        message: errorMessage(event.error),
        at,
        generation: event.generation,
        ...(capturedErrorDetails === undefined
          ? {}
          : { details: retainedValue(capturedErrorDetails) }),
      }
      if (capturedErrorDetails !== undefined) {
        this.#retainQueryError(event.queryId, metrics, capturedErrorDetails, at)
      }
    }

    const inspectedQuery = this.#inspectQueries().find(
      query => query.queryId === event.queryId && query.generation === event.generation,
    )
    const historyEntry =
      event.fetchId === undefined
        ? undefined
        : inspectedQuery?.fetchHistory?.find(entry => entry.fetchId === event.fetchId)
    const observedStartAt = historyEntry
      ? at + (historyEntry.startedAt - (event.timestamp ?? Date.now()))
      : at - event.durationMs
    const startAt = Math.max(observedStartAt, this.#timelineStartedAt)
    const endAt = Math.max(startAt, at)
    const trace = event.fetchId === undefined ? undefined : this.#fetchTraces.get(event.fetchId)
    const activeSpan =
      event.fetchId === undefined ? undefined : metrics.activeSpans.get(event.fetchId)
    if (event.fetchId !== undefined) metrics.activeSpans.delete(event.fetchId)
    // Reuse `activeSpan` in place so any `params` PayloadHandle registered on fetch:start
    // stays bound to the finished span (and is released when this span is later evicted).
    const span: QuerySpan = activeSpan ?? { startAt }
    Object.assign(span, {
      startAt,
      endAt,
      ok,
      durationMs: event.durationMs,
      ...(event.kind === 'fetch:end' ? { itemCount: event.itemCount } : {}),
      ...(event.fetchId === undefined ? {} : { fetchId: event.fetchId }),
      ...(trace?.reason ? { reason: trace.reason } : {}),
      ...(trace && trace.traceIds.length > 0 ? { traceIds: trace.traceIds } : {}),
      ...(event.graph && event.graph.length > 0 ? { graph: event.graph } : {}),
      ...(capturedErrorDetails === undefined
        ? {}
        : { errorDetails: retainedValue(capturedErrorDetails) }),
    })
    if (capturedErrorDetails !== undefined) {
      this.#retainSpanPayload(span, capturedErrorDetails, () => {
        span.errorDetails = EVICTED_VALUE
      })
    }
    const inspectedResult = ok ? inspectedQuery?.data : undefined
    if (inspectedResult !== undefined) {
      const result = this.#captureValue(inspectedResult)
      span.result = retainedValue(result)
      this.#retainSpanPayload(span, result, () => {
        span.result = EVICTED_VALUE
      })
    }
    const evictedSpan = metrics.spans.push(span)
    if (evictedSpan) {
      this.#releaseSpanPayloads(evictedSpan)
      this.#timelineEvictedCount++
    }
    if (event.fetchId !== undefined) this.#fetchTraces.delete(event.fetchId)

    const currentMatches = record.current?.generation === event.generation
    const retainedMatches =
      record.current === null && record.lastKnown.generation === event.generation
    if (!currentMatches && !retainedMatches) return
    const state = currentMatches ? record.current! : record.lastKnown
    const settled: CapturedQueryState = {
      ...state,
      status: ok ? 'success' : 'error',
      isFetching: false,
      ...(event.kind === 'fetch:end' ? { itemCount: event.itemCount } : {}),
      ...(inspectedQuery?.fetchHistory ? { fetchHistory: inspectedQuery.fetchHistory } : {}),
    }
    record.lastKnown = settled
    if (currentMatches) record.current = settled
  }

  #recordMutation(
    event: Extract<
      FigbirdEvent,
      {
        kind: 'mutate:start' | 'mutate:update' | 'mutate:end' | 'mutate:error' | 'mutate:rollback'
      }
    >,
    at: number,
  ): void {
    const id = `mutation:${event.mutationId}`
    const existing = this.#writes.get(id)
    const base: WriteRecord =
      existing ??
      ({
        id,
        type: 'mutation',
        status: 'in-flight',
        startedAt: at,
        startedWallAt: Date.now(),
        serviceName: event.serviceName,
        method: event.method,
        ...(event.id !== undefined ? { itemId: event.id } : {}),
        ...('optimistic' in event ? { optimistic: event.optimistic } : {}),
        ...('args' in event ? { args: retainedValue(this.#captureArgs(event.args)) } : {}),
        ...(event.traceId === undefined ? {} : { traceId: event.traceId }),
      } satisfies WriteRecord)

    if (event.kind === 'mutate:update') {
      this.#writes.set(id, {
        ...base,
        optimistic: event.optimistic,
        args: retainedValue(this.#captureArgs(event.args)),
      })
      return
    }
    if (event.kind === 'mutate:end') {
      this.#writes.set(id, {
        ...base,
        status: 'success',
        endedAt: at,
        durationMs: event.durationMs,
      })
      this.#trimWrites()
      return
    }
    if (event.kind === 'mutate:error') {
      const details = this.#captureValue(errorDetails(event.error))
      this.#writes.set(id, {
        ...base,
        status: 'error',
        endedAt: at,
        durationMs: event.durationMs,
        error: errorMessage(event.error),
        errorDetails: retainedValue(details),
        ...(base.optimistic || base.rolledBack ? { rolledBack: true } : {}),
      })
      this.#retainWriteError(id, details)
      this.#trimWrites()
      return
    }
    if (event.kind === 'mutate:rollback') {
      this.#writes.set(id, { ...base, status: 'rollback', rolledBack: true })
      this.#trimWrites()
      return
    }
    this.#writes.set(id, base)
  }

  #recordAction(
    event: Extract<FigbirdEvent, { kind: 'action:start' | 'action:end' | 'action:error' }>,
    at: number,
  ): void {
    const id = `action:${event.actionId}`
    const existing = this.#writes.get(id)
    const base: WriteRecord =
      existing ??
      ({
        id,
        type: 'action',
        status: 'in-flight',
        startedAt: at,
        startedWallAt: Date.now(),
        ...(event.name ? { name: event.name } : {}),
        ...('args' in event ? { args: retainedValue(this.#captureArgs(event.args)) } : {}),
      } satisfies WriteRecord)

    if (event.kind === 'action:end' || event.kind === 'action:error') {
      const details =
        event.kind === 'action:error' ? this.#captureValue(errorDetails(event.error)) : undefined
      this.#writes.set(id, {
        ...base,
        status: event.kind === 'action:end' ? 'success' : 'error',
        endedAt: at,
        durationMs: event.durationMs,
        ...(event.kind === 'action:error'
          ? {
              error: errorMessage(event.error),
              errorDetails: retainedValue(details),
            }
          : {}),
      })
      if (details !== undefined) this.#retainWriteError(id, details)
      this.#trimWrites()
      return
    }
    this.#writes.set(id, base)
  }

  #captureArgs(args: readonly unknown[]): readonly unknown[] {
    return this.#captureValue(args)
  }

  #captureEvent(event: FigbirdEvent): FigbirdEvent {
    switch (event.kind) {
      case 'fetch:start':
        return {
          ...event,
          ...(event.params === undefined ? {} : { params: this.#captureValue(event.params) }),
        }
      case 'realtime':
        return { ...event, item: this.#captureValue(event.item) }
      case 'cache:updated':
        return {
          ...event,
          item: this.#captureValue(event.item),
          previousItem: this.#captureValue(event.previousItem),
        }
      case 'fetch:error':
      case 'mutate:error':
      case 'read:error':
      case 'action:error':
      case 'connection:error':
        return {
          ...event,
          error: errorFromDetails(this.#captureValue(errorDetails(event.error)), {
            name: event.error.name,
            message: event.error.message,
          }),
        }
      case 'mutate:start':
        return {
          kind: event.kind,
          ...(event.timestamp === undefined ? {} : { timestamp: event.timestamp }),
          mutationId: event.mutationId,
          ...(event.traceId === undefined ? {} : { traceId: event.traceId }),
          serviceName: event.serviceName,
          method: event.method,
          optimistic: event.optimistic,
          ...(event.id === undefined ? {} : { id: event.id }),
        }
      case 'mutate:update':
        return {
          ...event,
          args: this.#captureArgs(event.args),
        }
      case 'read:start':
        return {
          ...event,
          ...(event.args === undefined ? {} : { args: this.#captureArgs(event.args) }),
        }
      case 'action:start':
        return {
          kind: event.kind,
          ...(event.timestamp === undefined ? {} : { timestamp: event.timestamp }),
          actionId: event.actionId,
          ...(event.name ? { name: event.name } : {}),
        }
      default:
        return { ...event }
    }
  }

  #captureConnectionEvent(event: ConnectionFigbirdEvent): ConnectionFigbirdEvent {
    if (event.kind === 'connection:error' || event.kind === 'connection:reconnect-failed') {
      if (!event.error) return { ...event }
      return {
        ...event,
        error: errorFromDetails(this.#captureValue(errorDetails(event.error)), {
          name: event.error.name,
          message: event.error.message,
        }),
      }
    }
    return { ...event }
  }

  #retainEventPayload(item: DevtoolsEvent): void {
    const payload = payloadForRetention(item.event)
    if (payload === undefined) return
    item.payload = retainedValue(payload)
    const handle = this.#payloads.retain(payload, () => {
      item.event = eventWithoutPayload(item.event)
      item.payload = EVICTED_VALUE
      this.#scheduleNotify()
    })
    this.#eventPayloadHandles.set(item, handle)
  }

  #retainRealtimePayload(item: TimelineRealtimeEvent): void {
    const payload = item.payload?.state === 'retained' ? item.payload.value : undefined
    if (payload === undefined) return
    const handle = this.#payloads.retain(payload, () => {
      item.payload = EVICTED_VALUE
      this.#timelinePayloadsEvicted++
      this.#scheduleNotify()
    })
    this.#realtimePayloadHandles.set(item, handle)
  }

  #retainSpanPayload(span: QuerySpan, value: unknown, evict: () => void): void {
    const handle = this.#payloads.retain(value, () => {
      evict()
      this.#timelinePayloadsEvicted++
      this.#scheduleNotify()
    })
    const handles = this.#spanPayloadHandles.get(span) ?? []
    handles.push(handle)
    this.#spanPayloadHandles.set(span, handles)
  }

  #releaseSpanPayloads(span: QuerySpan): void {
    for (const handle of this.#spanPayloadHandles.get(span) ?? []) {
      this.#payloads.release(handle)
    }
    this.#spanPayloadHandles.delete(span)
  }

  #retainQueryError(queryId: string, metrics: QueryMetrics, details: unknown, at: number): void {
    this.#payloads.release(this.#queryErrorPayloadHandles.get(queryId))
    const handle = this.#payloads.retain(details, () => {
      if (metrics.lastError?.at !== at) return
      metrics.lastError = { ...metrics.lastError, details: EVICTED_VALUE }
      this.#scheduleNotify()
    })
    this.#queryErrorPayloadHandles.set(queryId, handle)
  }

  #retainWriteArgs(id: string): void {
    const write = this.#writes.get(id)
    if (write?.args?.state !== 'retained') return
    this.#releaseWritePayloads(id)
    const handle = this.#payloads.retain(write.args.value, () => {
      const current = this.#writes.get(id)
      if (!current) return
      this.#writes.set(id, { ...current, args: EVICTED_VALUE })
      this.#timelinePayloadsEvicted++
      this.#scheduleNotify()
    })
    this.#writePayloadHandles.set(id, [handle])
  }

  #retainWriteError(id: string, details: unknown): void {
    const handle = this.#payloads.retain(details, () => {
      const current = this.#writes.get(id)
      if (!current) return
      this.#writes.set(id, { ...current, errorDetails: EVICTED_VALUE })
      this.#timelinePayloadsEvicted++
      this.#scheduleNotify()
    })
    const handles = this.#writePayloadHandles.get(id) ?? []
    handles.push(handle)
    this.#writePayloadHandles.set(id, handles)
  }

  #releaseWritePayloads(id: string): void {
    for (const handle of this.#writePayloadHandles.get(id) ?? []) {
      this.#payloads.release(handle)
    }
    this.#writePayloadHandles.delete(id)
  }

  #trimTimeline(): void {
    const candidates = (): TimelineEvictionCandidate[] => {
      const result: TimelineEvictionCandidate[] = []
      for (const record of this.#queries.values()) {
        const span = record.metrics.spans.first()
        if (span) result.push({ at: span.startAt, kind: 'span', record })
      }
      const realtime = this.#timelineRealtime.first()
      if (realtime) result.push({ at: realtime.at, kind: 'realtime' })
      const connection = this.#timelineConnection.first()
      if (connection) result.push({ at: connection.at, kind: 'connection' })
      for (const write of this.#writes.values()) {
        if (write.status !== 'in-flight' && write.startedAt >= this.#timelineStartedAt) {
          result.push({ at: write.startedAt, kind: 'write', id: write.id })
        }
      }
      for (const read of this.#reads.values()) {
        if (read.endAt !== undefined)
          result.push({ at: read.startAt, kind: 'read', id: read.readId })
      }
      return result
    }

    let retained =
      [...this.#queries.values()].reduce(
        (total, record) => total + record.metrics.spans.length,
        0,
      ) +
      this.#timelineRealtime.length +
      this.#timelineConnection.length +
      [...this.#reads.values()].filter(read => read.endAt !== undefined).length +
      [...this.#writes.values()].filter(
        write => write.status !== 'in-flight' && write.startedAt >= this.#timelineStartedAt,
      ).length

    while (retained > this.#timelineLimit) {
      const oldest = candidates().sort((a, b) => a.at - b.at)[0]
      if (!oldest) break
      if (oldest.kind === 'span') {
        const span = oldest.record.metrics.spans.shift()
        if (span) this.#releaseSpanPayloads(span)
      } else if (oldest.kind === 'realtime') {
        const item = this.#timelineRealtime.shift()
        if (item) this.#payloads.release(this.#realtimePayloadHandles.get(item))
      } else if (oldest.kind === 'connection') {
        this.#timelineConnection.shift()
      } else if (oldest.kind === 'read') {
        this.#reads.delete(oldest.id)
      } else {
        this.#releaseWritePayloads(oldest.id)
        this.#writes.delete(oldest.id)
      }
      retained--
      this.#timelineEvictedCount++
    }

    const cutoff = now() - MAX_ACTIVE_FETCH_MS
    for (const [id, read] of this.#reads) {
      if (read.endAt === undefined && read.startAt < cutoff) {
        this.#reads.delete(id)
        this.#timelineEvictedCount++
      }
    }
    for (const [id, write] of this.#writes) {
      if (write.status === 'in-flight' && write.startedAt < cutoff) {
        this.#releaseWritePayloads(id)
        this.#writes.delete(id)
        this.#timelineEvictedCount++
      }
    }
    for (const record of this.#queries.values()) {
      for (const [fetchId, span] of record.metrics.activeSpans) {
        if (span.startAt >= cutoff) continue
        this.#releaseSpanPayloads(span)
        record.metrics.activeSpans.delete(fetchId)
        this.#fetchTraces.delete(fetchId)
        this.#timelineEvictedCount++
      }
    }
    for (const [fetchId, trace] of this.#fetchTraces) {
      if (trace.startedAt < cutoff) this.#fetchTraces.delete(fetchId)
    }
    this.#trimTimelineTraces()
  }

  #trimTimelineTraces(): void {
    const retained = new Set<number>()
    for (const record of this.#queries.values()) {
      for (const span of record.metrics.spans.toArray()) {
        for (const traceId of span.traceIds ?? []) retained.add(traceId)
      }
      for (const span of record.metrics.activeSpans.values()) {
        for (const traceId of span.traceIds ?? []) retained.add(traceId)
      }
    }
    for (const item of this.#timelineRealtime.toArray()) {
      if (item.traceId !== undefined) retained.add(item.traceId)
    }
    for (const item of this.#timelineConnection.toArray()) {
      if (item.event.traceId !== undefined) retained.add(item.event.traceId)
    }
    for (const write of this.#writes.values()) {
      if (write.traceId !== undefined && write.startedAt >= this.#timelineStartedAt) {
        retained.add(write.traceId)
      }
    }
    this.#timelineTraces.retainOnly(retained)
  }

  #trimWrites(): void {
    if (this.#writes.size <= this.#writeLimit) return
    const settled = [...this.#writes.values()]
      .filter(write => write.status !== 'in-flight')
      .sort((a, b) => a.startedAt - b.startedAt)
    for (const write of settled) {
      if (this.#writes.size <= this.#writeLimit) break
      this.#releaseWritePayloads(write.id)
      this.#writes.delete(write.id)
      this.#timelineEvictedCount++
    }
  }

  #inspectQueries(): InspectedQuery[] {
    return this.#figbird ? this.#figbird.inspect() : this.#remoteQueries
  }

  #inspectCache(): InspectedCacheService[] {
    return this.#figbird ? (this.#figbird.inspectCache?.() ?? []) : this.#remoteCache
  }

  #inspectRelational(): InspectedRelationalQuery[] {
    return this.#figbird ? (this.#figbird.inspectRelational?.() ?? []) : this.#remoteRelational
  }
}
