import type { Clock } from './clock.js'
import { RelationalQueryLifetime } from './relationalQueryLifetime.js'
import { ChunkedRelationQuery, type ChunkedRelationSnapshot } from './relationChunks.js'
import { compileRelations, type RelationPlan, type RelationQueryPlan } from './relationPlan.js'
import { hashObject } from './hash.js'
import type { MatcherContext, PageSource } from '../adapters/adapter.js'
import { cursorQueryCanKeepPrefix, cursorQueryInputsUnchanged } from './cursorMaintenance.js'
import type { QueryAST } from './queryBuilder.js'
import { planRootPagination, rootAllPages, rootServerReasons } from './queryClassification.js'
import type { QueryRef } from './queryRef.js'
import type { QueryLifecycleConfig } from './queryIdentity.js'
import type {
  MatchResult,
  ProcessedProjectionEvent,
  ProcessedCacheEvent,
  QueryConfig,
  QueryDescriptor,
  QueryGraphRef,
  RealtimeInvalidation,
  ServiceState,
} from './queryTypes.js'
import {
  PagedQueryRoot,
  SingleQueryRoot,
  subscribeAndSeed,
  type PaginatedRootSource,
  type InspectedPagination,
  type RelationalPaginationState,
  type RootMetadata,
  type RootSource,
} from './queryRoots.js'
import {
  createRelationAssembler,
  embeddedIds,
  perParentSource,
  sourceSet,
  uniqueSourceValues,
  type AssembledRelationData,
} from './relationalAssembly.js'
import {
  collectRelationalFilterDependencies,
  type RelationalFilterDependency,
  createRelationalFilterMatcher,
  getFieldValue,
  hasRelationalFilter,
  relationalFilterServerReasons,
  shouldRefetchRelationalFilterQuery,
} from './relationalFilters.js'
import type { AnySchema, Schema } from './schema.js'
import { resolveServicePath } from './schema.js'
import type { ValueComparator } from './sort.js'

export type { RelationalPaginationState } from './queryRoots.js'

// This module is organised top-down: the consumer-facing RelationalQueryRef first,
// followed by its relation-subscription machinery. Root query execution lives in
// queryRoots.ts and the pure assembly pass lives in relationalAssembly.ts.

// Above this many parents, a windowed relation's per-parent queries are almost
// certainly the wrong shape (N requests for one screen) — warn and point at embed.
const WINDOWED_RELATION_FANOUT_WARN_THRESHOLD = 10

/**
 * The narrow contract the relational engine needs from a Figbird instance. Keeping
 * this structural (rather than importing the Figbird class) avoids a circular
 * dependency and states exactly what the engine relies on.
 */
export interface RelationalQueryHost<TParams, TMeta extends Record<string, unknown>, TQuery> {
  adapter: {
    getId(item: unknown): string | number | undefined
    isIdField?(serviceName: string, field: string): boolean
    matcher(
      query: TQuery | undefined,
      options?: unknown,
      context?: MatcherContext,
    ): (item: unknown) => boolean
    pageSource?(serviceName: string): PageSource<TParams, TMeta> | undefined
  }
  clock: Clock
  queryStore: {
    isObservabilityActive(): boolean
    readonly fetchRevision: number
    subscribeToProcessedEvents(fn: (event: ProcessedCacheEvent) => void): () => void
    subscribeToRealtimeInvalidations(fn: (event: RealtimeInvalidation) => void): () => void
    subscribeToProjectionSettlements(fn: (event: ProcessedProjectionEvent) => void): () => void
    ensureRealtimeSubscription(serviceName: string): () => void
    reapplyQuery(queryId: string, mutationLaneKeys: ReadonlySet<string>): void
    /** The instance's value comparator, shared with every store-side sort. */
    readonly compare: ValueComparator
  }
  getState(): Map<string, ServiceState<TMeta>>
  /** Returns a QueryRef; typed loosely here and re-typed once at the engine's seam. */
  queryDesc(
    desc: QueryDescriptor,
    config?: QueryConfig<unknown, unknown> & QueryLifecycleConfig,
  ): unknown
}

/**
 * State for relational queries.
 *
 * The success arm carries `error` so that a failed *refetch* doesn't tear down a
 * screen that already has data: the query keeps serving the last successful
 * snapshot with the failure attached, and clears it on the next successful fetch.
 * The `error` status is reserved for cold failures — no successful data was ever
 * produced for this query.
 */
export type RelationalQueryState<T> =
  | {
      status: 'idle' | 'loading'
      data: null
      error: null
      isFetching: boolean
      pagination?: RelationalPaginationState
    }
  | {
      status: 'success'
      data: T
      error: Error | null
      isFetching: boolean
      pagination?: RelationalPaginationState
    }
  | {
      status: 'error'
      data: null
      error: Error
      isFetching: boolean
      pagination?: RelationalPaginationState
    }

/** A junction owns both hops; each map key represents one declared relation. */
type RelationSub<TMeta extends Record<string, unknown>> =
  | { kind: 'empty' }
  | { kind: 'fanIn'; query: ChunkedRelationQuery<TMeta> }
  | {
      kind: 'junction'
      junction: ChunkedRelationQuery<TMeta>
      /** Opened once every junction chunk has produced rows. */
      destination: ChunkedRelationQuery<TMeta> | null
    }
  | {
      kind: 'perParent'
      sourceKey: string
      children: Map<
        string,
        {
          queryRef: QueryRef<unknown[], unknown, TMeta>
          unsub: () => void
        }
      >
    }

/** Result of gathering every relation's current data ahead of assembly. */
type GatherResult = {
  kind: 'ready' | 'loading' | 'error'
  error: Error | null
  isFetching: boolean
  /** Data refs keyed for change detection (includes junction/per-parent sub-keys). */
  dataRefs: Map<string, unknown[] | null>
  /** Ready node data shaped for the pure assembly pass. */
  assembly: Map<string, AssembledRelationData>
}

export interface InspectedRelationalQuery {
  key: string
  name?: string
  service: string
  ast: QueryAST
  pagination?: InspectedPagination
  /** Current assembled result when the relational query has settled successfully. */
  data?: unknown
  /** Mounted consumers, excluding internal prepare/prefetch pins. */
  subscriberCount?: number
  prefetchCount?: number
  prepareCount?: number
  nodes: Array<{
    path: string
    role?: 'junction'
    queryId: string
  }>
}

/** Internal escape hatch for consumers that need a custom root query boundary. */
export interface RelationalRootOverride {
  descriptor: QueryDescriptor
  config?: QueryConfig<unknown, unknown> & QueryLifecycleConfig
}

interface RelationalQueryOptions {
  onIdle?: () => void
  onLeaseExpired?: () => void
  defaultStaleTime?: number
  root?: RelationalRootOverride
}

/**
 * Reference to a relational query with nested relations.
 * Manages multiple sub-queries and assembles data on-the-fly from entity caches.
 */
const RELATIONAL_QUERY_REF_BRAND = Symbol.for('figbird.relationalQueryRef')

/** Shared identity and failure-observation state for queries suspended together. */
export interface ColdReadGroup {
  observed: boolean
}

export class RelationalQueryRef<
  T,
  S extends Schema = AnySchema,
  TParams = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
  TQuery = Record<string, unknown>,
> {
  readonly [RELATIONAL_QUERY_REF_BRAND] = true
  #host: RelationalQueryHost<TParams, TMeta, TQuery>
  #ast: QueryAST
  #schema: S
  #queryId: string
  #nextGraphRun = 1
  #graphRunId: string | null = null
  #graphCompletionScheduled = false

  // The root data source — a single find/get query, or a page accumulator for
  // `.paginate()` builders. `#pagedRoot` aliases the same object when paginated so
  // pagination-specific calls (loadMore, pagination block) don't need casts.
  #root: RootSource | null = null
  #pagedRoot: PaginatedRootSource | null = null

  // Per-relation state, keyed by dotted relation path (e.g. "comments" or
  // "comments.reactions"). A relation is "synced" once its entry exists here — even a
  // kind:'empty' entry counts, so loading detection doesn't hang on empty relations.
  #relationSubs: Map<string, RelationSub<TMeta>> = new Map()
  #lifetime: RelationalQueryLifetime<(state: RelationalQueryState<T>) => void>
  #processedEventUnsub: (() => void) | null = null
  // Strictest active subscriber freshness tolerance — applied to newly-created
  // internal subscriptions. Existing subscriptions are prodded through ensureFresh()
  // when each subscriber joins, so late strict readers are honored too.
  #staleTime = 0
  readonly #defaultStaleTime: number
  // Snapshot mode: the whole tree is fetched once and frozen — every internal query
  // subscribes with realtime disabled, and relational-filter invalidation is skipped.
  get #realtimeMode(): 'merge' | 'disabled' {
    return this.#ast.snapshot ? 'disabled' : 'merge'
  }

  // Snapshot identity caching — useSyncExternalStore requires getSnapshot() to return
  // ref-equal values when nothing has changed, otherwise React detects a tear and
  // re-renders forever. `#lastSnapshot` always holds the unwrapped snapshot; the
  // paginate wrapper (snapshot + pagination block) is cached separately alongside the
  // inner snapshot it was built from.
  #lastSnapshot: RelationalQueryState<T> | null = null
  #lastWrappedSnapshot: RelationalQueryState<T> | null = null
  #lastWrappedInner: RelationalQueryState<T> | null = null
  #lastRootData: unknown[] | null = null
  // Last-seen data ref per relation key — triggers reassembly when a relation's query
  // data changes (e.g. realtime event landed a new matching entity).
  #lastRelationData: Map<string, unknown[] | null> = new Map()
  // The previous relation input is merged node-by-node with a partial gather. This
  // keeps an unresolved leaf stale without rolling back unrelated optimistic edges.
  #lastRelationAssembly: Map<string, AssembledRelationData> | null = null
  #lastGatherWasPartial = false
  #assembleRelations: ReturnType<typeof createRelationAssembler> | null = null

  // Relation keys that already produced a fan-out warning — warn once per relation,
  // not on every sync pass.
  #fanOutWarnedKeys: Set<string> = new Set()

  #coldReadGroup: ColdReadGroup = { observed: false }

  /** @internal Queries suspended together share one abandoned-read retention unit. */
  get coldReadGroup(): ColdReadGroup {
    return this.#coldReadGroup
  }

  setColdReadGroup(group: ColdReadGroup): void {
    this.#coldReadGroup = group
  }

  #onIdle: (() => void) | null
  #onLeaseExpired: (() => void) | null
  #onEvict: (() => void) | null = null
  #name: string | undefined
  #rootOverride: RelationalRootOverride | null
  #relationPlans: RelationPlan[]
  #pendingRelationSyncs = new Map<RelationPlan[], unknown[]>()
  #syncingRelations = false

  constructor(
    host: RelationalQueryHost<TParams, TMeta, TQuery>,
    ast: QueryAST,
    schema: S,
    onEvict?: () => void,
    options?: RelationalQueryOptions,
  ) {
    this.#host = host
    this.#ast = ast
    this.#schema = schema
    this.#relationPlans = compileRelations(ast, schema, ast.snapshot ? 'disabled' : 'merge')
    this.#queryId = `rq/${hashObject(options?.root ? { ast, root: options.root } : ast)}`
    this.#onIdle = options?.onIdle ?? null
    this.#onLeaseExpired = options?.onLeaseExpired ?? null
    this.#onEvict = onEvict ?? null
    this.#defaultStaleTime = options?.defaultStaleTime ?? 0
    this.#lifetime = new RelationalQueryLifetime(host.clock, this.#defaultStaleTime)
    this.#rootOverride = options?.root ?? null
  }

  /** Returns internal details of this query reference (for debugging/testing). */
  details(): { queryId: string; ast: QueryAST; name?: string } {
    return {
      queryId: this.#queryId,
      ast: this.#ast,
      ...(this.#name ? { name: this.#name } : {}),
    }
  }

  /** Attach best-effort display metadata. It is never part of query identity. */
  setDisplayName(name: string | undefined): void {
    if (name && !this.#name) {
      this.#name = name
    }
  }

  /** Stable devtools projection for the store-level queries backing this ref. */
  inspect(): InspectedRelationalQuery {
    const nodes: InspectedRelationalQuery['nodes'] = []
    for (const queryId of this.#root?.queryIds() ?? []) {
      nodes.push({ path: '(root)', queryId })
    }
    for (const { queryRef, path, role } of this.#queryLeaves()) {
      nodes.push({ path, ...(role ? { role } : {}), queryId: queryRef.details().queryId })
    }
    const snapshot = this.getSnapshot()
    const listenerMetadata = [...this.#lifetime.owners.values()]
    return {
      key: this.#queryId,
      ...(this.#name ? { name: this.#name } : {}),
      service: this.#ast.service,
      ast: this.#ast,
      ...(this.#pagedRoot ? { pagination: this.#pagedRoot.inspectPagination() } : {}),
      ...(snapshot.status === 'success' ? { data: snapshot.data } : {}),
      subscriberCount: listenerMetadata.filter(({ source }) => source === 'subscriber').length,
      prefetchCount: listenerMetadata.filter(({ source }) => source === 'prefetch').length,
      prepareCount: listenerMetadata.filter(({ source }) => source === 'prepare').length,
      nodes,
    }
  }

  /** Returns a stable hash representing the query AST. */
  hash(): string {
    return this.#queryId
  }

  /**
   * The builder kind this ref was interned from — how consumers (the hooks' result
   * projection) learn a ref is paginated without reaching back into the builder.
   */
  kind(): QueryAST['kind'] {
    return this.#ast.kind
  }

  /** Adapter-neutral metadata for the root query, excluding relation-only updates. */
  rootMetadata(): RootMetadata {
    return (
      this.#root?.metadata() ?? {
        continuation: { kind: 'done' },
        total: undefined,
      }
    )
  }

  /**
   * The host returns adapter-typed refs; the engine re-types them once here at its
   * only construction seam instead of casting at every call site.
   */
  #query(
    desc: QueryDescriptor,
    config: QueryConfig<unknown, unknown> & QueryLifecycleConfig,
  ): QueryRef<unknown[], unknown, TMeta> {
    return this.#host.queryDesc(desc, config) as QueryRef<unknown[], unknown, TMeta>
  }

  /**
   * Subscribes to this relational query's state. Triggers fetching if needed.
   * Returns an unsubscribe function.
   *
   * Note: Does NOT call fn synchronously - useSyncExternalStore expects this.
   */
  subscribe(
    fn: (state: RelationalQueryState<T>) => void,
    options?: {
      staleTime?: number | undefined
      /** @internal Identifies non-UI pins in devtools. */
      source?: 'subscriber' | 'prepare' | 'prefetch'
    },
  ): () => void {
    const freshness = this.#lifetime.retain(fn, options)
    this.#staleTime = this.#lifetime.staleTime()
    if (!this.#root) {
      this.#setupRoot()
    } else {
      this.#root.setStaleTime(this.#staleTime)
      if (freshness.kind === 'check') {
        this.#ensureFresh(freshness.staleTime, freshness.fetchedAfter)
      }
    }

    // Don't call fn synchronously - useSyncExternalStore will call getSnapshot() instead

    return () => {
      this.#lifetime.release(fn)
      this.#staleTime = this.#lifetime.staleTime()
      this.#root?.setStaleTime(this.#staleTime)

      // Clean up if no more listeners — but not synchronously. React StrictMode
      // unsubscribes and immediately resubscribes every mount; tearing down on the
      // spot would evict this ref and reset its state, so the resubscribed hook
      // would find a cold replacement on its next render and re-suspend, forever.
      // Deferring by a microtask lets a back-to-back resubscribe cancel the teardown.
      if (this.#lifetime.owners.size === 0) {
        this.#scheduleCleanup()
      }
    }
  }

  /** @internal Retain an idempotent speculative lease until its freshness window expires. */
  prefetch(staleTime: number): void {
    this.#lifetime.prefetch(staleTime, () =>
      this.subscribe(() => {}, { source: 'prefetch', staleTime }),
    )
  }

  #beginGraphRun(): string | null {
    if (!this.#host.queryStore.isObservabilityActive()) {
      this.#graphRunId = null
      return null
    }
    const runId = `${this.#queryId}:${this.#nextGraphRun++}`
    this.#graphRunId = runId
    return runId
  }

  #graph(path: string, role?: QueryGraphRef['role']): QueryGraphRef | undefined {
    if (!this.#graphRunId) return undefined
    return {
      operationId: this.#queryId,
      runId: this.#graphRunId,
      path,
      ...(role ? { role } : {}),
    }
  }

  #ensureFresh(staleTime: number, fetchedAfter?: number): void {
    if (!this.#graphRunId) this.#beginGraphRun()
    this.#root?.ensureFresh(staleTime, this.#graph('(root)'), fetchedAfter)
    for (const { queryRef, path, role } of this.#queryLeaves()) {
      queryRef.ensureFresh({ staleTime, graph: this.#graph(path, role), fetchedAfter })
    }
    this.#scheduleGraphRunCompletion(this.getSnapshot())
  }

  *#queryLeaves(): Generator<{
    queryRef: QueryRef<unknown[], unknown, TMeta>
    path: string
    role?: 'junction'
  }> {
    for (const [path, sub] of this.#relationSubs) {
      switch (sub.kind) {
        case 'empty':
          break
        case 'fanIn':
          for (const queryRef of sub.query.queryRefs()) yield { queryRef, path }
          break
        case 'junction':
          for (const queryRef of sub.junction.queryRefs()) {
            yield { queryRef, path, role: 'junction' }
          }
          for (const queryRef of sub.destination?.queryRefs() ?? []) yield { queryRef, path }
          break
        case 'perParent':
          for (const child of sub.children.values()) {
            yield { queryRef: child.queryRef, path }
          }
          break
      }
    }
  }

  #scheduleCleanup(): void {
    this.#lifetime.scheduleCleanup(
      () => {
        if (this.#root === null) return false
        if (!this.#lifetime.awaited) return true
        // A render is suspended on this read. Tearing the graph down would leave its
        // promise unsettled, so the read stays and is handed over to that render.
        this.#lifetime.handoffToAwaitingRender(() =>
          this.#handleLeaseExpired(() => this.#onLeaseExpired?.()),
        )
        return false
      },
      () => this.#cleanup(),
    )
  }

  /** @internal Seed a Suspense render from store data using that reader's freshness policy. */
  prepareRead(staleTime?: number): void {
    if (this.#root) return
    this.#staleTime = staleTime ?? this.#defaultStaleTime
    this.#setupRoot()
  }

  /** Returns the latest snapshot of the relational query state. */
  getSnapshot(): RelationalQueryState<T> {
    if (!this.#root) return this.#fetchingSnapshot()

    const root = this.#root.snapshot()
    if (root.phase === 'error') return this.#errorSnapshot(root.error!)
    if (root.phase === 'loading') return this.#fetchingSnapshot()

    const gathered = this.#gatherRelationData()
    if (gathered.kind === 'loading' && this.#lastSnapshot?.status !== 'success') {
      return this.#fetchingSnapshot()
    }
    if (gathered.kind === 'error' && this.#lastSnapshot?.status !== 'success') {
      return this.#errorSnapshot(gathered.error!)
    }

    const assembly = this.#mergeRelationAssembly(gathered.assembly)
    const becameComplete = this.#lastGatherWasPartial && gathered.kind === 'ready'
    const isFetching = root.isFetching || gathered.isFetching
    const error =
      root.error ??
      gathered.error ??
      (gathered.kind === 'loading' && this.#lastSnapshot?.status === 'success'
        ? this.#lastSnapshot.error
        : null)

    // Decide whether the assembled output could have changed. Reassemble if root data
    // or any relation data ref has changed. This is what lets realtime events on
    // relation services propagate into the assembled view: a new matching comment
    // mutates the comments query's data ref → we reassemble → the new comment appears
    // under the right issue.
    let inputsChanged =
      becameComplete ||
      this.#lastRootData !== root.rows ||
      this.#lastRelationData.size !== gathered.dataRefs.size
    if (!inputsChanged) {
      for (const [key, data] of gathered.dataRefs) {
        if (this.#lastRelationData.get(key) !== data) {
          inputsChanged = true
          break
        }
      }
    }

    // Reaching this point means the root and every relation are healthy, so a snapshot
    // still carrying a refetch error must be rebuilt (clearing it) even when the data
    // itself is unchanged.
    if (
      !inputsChanged &&
      this.#lastSnapshot?.status === 'success' &&
      this.#lastSnapshot.error === error &&
      this.#lastSnapshot.isFetching === isFetching
    ) {
      return this.#wrap(this.#lastSnapshot)
    }

    const data =
      !inputsChanged && this.#lastSnapshot?.status === 'success'
        ? this.#lastSnapshot.data
        : this.#assemble(root.rows, assembly)

    this.#lastRootData = root.rows
    this.#lastRelationData = gathered.dataRefs
    this.#lastRelationAssembly = assembly
    this.#lastGatherWasPartial = gathered.kind !== 'ready'
    this.#lastSnapshot = {
      status: 'success',
      data,
      error,
      isFetching,
    }

    return this.#wrap(this.#lastSnapshot)
  }

  /**
   * While the root is fetching but we already have a successful snapshot, keep it on
   * screen. Relation loading is handled node-by-node in #gatherRelationData instead.
   */
  #fetchingSnapshot(): RelationalQueryState<T> {
    if (this.#lastSnapshot?.status === 'success') {
      if (!this.#lastSnapshot.isFetching) {
        this.#lastSnapshot = { ...this.#lastSnapshot, isFetching: true }
      }
      return this.#wrap(this.#lastSnapshot)
    }
    if (!this.#lastSnapshot || this.#lastSnapshot.status !== 'loading') {
      this.#lastSnapshot = {
        status: 'loading',
        data: null,
        error: null,
        isFetching: true,
      }
    }
    return this.#wrap(this.#lastSnapshot)
  }

  #mergeRelationAssembly(
    current: Map<string, AssembledRelationData>,
  ): Map<string, AssembledRelationData> {
    if (!this.#lastRelationAssembly) return current
    const merged = new Map(this.#lastRelationAssembly)
    for (const [key, value] of current) merged.set(key, value)
    return merged
  }

  #assemble(rootRows: unknown[], assembly: Map<string, AssembledRelationData>): T {
    this.#assembleRelations ??= createRelationAssembler(
      this.#relationPlans,
      this.#host.queryStore.compare,
    )
    const assembled = this.#assembleRelations(rootRows, assembly)
    return this.#ast.kind !== 'paginate' && this.#ast.cardinality === 'one'
      ? ((assembled[0] ?? null) as T)
      : (assembled as unknown as T)
  }

  /**
   * A failure with a previous successful snapshot keeps that snapshot on screen and
   * attaches the error — a background refetch failing must not unmount a working view
   * (the hook only throws on `status: 'error'`, which this path never produces). The
   * error stays attached across retries (#fetchingSnapshot preserves it, so an error
   * banner doesn't flicker off while a retry is in flight) and clears when the next
   * successful assembly in getSnapshot() writes `error: null`.
   */
  #errorSnapshot(error: Error): RelationalQueryState<T> {
    if (this.#lastSnapshot?.status === 'success') {
      if (this.#lastSnapshot.error !== error || this.#lastSnapshot.isFetching) {
        this.#lastSnapshot = { ...this.#lastSnapshot, error, isFetching: false }
      }
      return this.#wrap(this.#lastSnapshot)
    }
    if (
      !this.#lastSnapshot ||
      this.#lastSnapshot.status !== 'error' ||
      this.#lastSnapshot.error !== error
    ) {
      this.#lastSnapshot = {
        status: 'error',
        data: null,
        error,
        isFetching: false,
      }
    }
    return this.#wrap(this.#lastSnapshot)
  }

  /**
   * Attach the pagination block for paginated queries. Reuses the previously wrapped
   * snapshot when both the inner snapshot and the pagination block are ref-equal —
   * this is what gives useSyncExternalStore a stable snapshot across reads.
   */
  #wrap(s: RelationalQueryState<T>): RelationalQueryState<T> {
    const paged = this.#pagedRoot
    if (!paged) return s
    const pagination = paged.pagination()
    const prev = this.#lastWrappedSnapshot
    if (prev && this.#lastWrappedInner === s && prev.pagination === pagination) {
      return prev
    }
    const wrapped = { ...s, pagination }
    this.#lastWrappedInner = s
    this.#lastWrappedSnapshot = wrapped
    return wrapped
  }

  /**
   * Walk the compiled plan collecting every relation's current data. Loading and errors
   * are aggregate state, not short-circuits: ready siblings and parent edges remain
   * available for assembly while one leaf settles. The caller overlays this partial
   * assembly onto the previous one, giving relational queries node-level SWR rather
   * than rolling the entire graph back.
   */
  #gatherRelationData(
    plans: RelationPlan[] = this.#relationPlans,
    acc: {
      kind: GatherResult['kind']
      error: Error | null
      isFetching: boolean
      dataRefs: Map<string, unknown[] | null>
      assembly: Map<string, AssembledRelationData>
    } = {
      kind: 'ready',
      error: null,
      isFetching: false,
      dataRefs: new Map(),
      assembly: new Map(),
    },
  ): GatherResult {
    const loading = () => {
      if (acc.kind === 'ready') acc.kind = 'loading'
      acc.isFetching = true
    }
    const failed = (error: Error) => {
      acc.kind = 'error'
      acc.error ??= error
    }
    // Chunked hops expose the rows of their resolved chunks even while a new chunk
    // loads, so existing parents keep fresh relations when the id set grows.
    const track = (s: ChunkedRelationSnapshot) => {
      if (s.status === 'loading') loading()
      else if (s.status === 'error') failed(s.error!)
      acc.error ??= s.error
      acc.isFetching ||= s.isFetching
    }
    for (const plan of plans) {
      const { key } = plan
      const sub = this.#relationSubs.get(key)

      if (plan.kind === 'missing') {
        // Missing relationship definition was warned about in sync, which parks an
        // 'empty' sub so rendering doesn't block on it.
        if (sub) {
          acc.dataRefs.set(key, null)
          acc.assembly.set(key, { kind: 'none' })
        }
        continue
      }

      // Relations are synced lazily from parent success; a declared relation whose
      // sub doesn't exist yet simply hasn't been reached — the snapshot is loading.
      if (!sub) {
        acc.dataRefs.set(key, null)
        loading()
        continue
      }

      switch (sub.kind) {
        case 'empty': {
          // No parent rows ⇒ no nested subs exist either; nothing to recurse into.
          acc.dataRefs.set(key, null)
          acc.assembly.set(key, { kind: 'none' })
          break
        }
        case 'fanIn': {
          const s = sub.query.snapshot()
          track(s)
          acc.dataRefs.set(key, s.rows)
          acc.assembly.set(key, { kind: 'fanIn', items: s.rows })
          this.#gatherRelationData(plan.children, acc)
          break
        }
        case 'junction': {
          const js = sub.junction.snapshot()
          track(js)
          acc.dataRefs.set(`${key}#junction`, js.rows)
          if (!sub.destination) {
            acc.dataRefs.set(key, null)
            acc.assembly.set(key, this.#pendingJunctionAssembly(key, js.rows))
            loading()
            continue
          }
          const ds = sub.destination.snapshot()
          track(ds)
          acc.dataRefs.set(key, ds.rows)
          acc.assembly.set(key, { kind: 'junction', items: ds.rows, junctionItems: js.rows })
          this.#gatherRelationData(plan.children, acc)
          break
        }
        case 'perParent': {
          acc.dataRefs.set(key, null)
          const previous = this.#lastRelationAssembly?.get(key)
          const byParent = new Map<string, unknown[]>()
          for (const [childKey, child] of sub.children) {
            const s = child.queryRef.getSnapshot()
            if (!s || s.status === 'loading') {
              acc.dataRefs.set(`${key}#parent:${childKey}`, null)
              const stale = previous?.kind === 'perParent' ? previous.byParent.get(childKey) : null
              if (stale) byParent.set(childKey, stale)
              loading()
              continue
            }
            if (s.status === 'error') {
              acc.dataRefs.set(`${key}#parent:${childKey}`, null)
              const stale = previous?.kind === 'perParent' ? previous.byParent.get(childKey) : null
              if (stale) byParent.set(childKey, stale)
              failed(s.error)
              continue
            }
            acc.error ??= s.error
            acc.isFetching ||= s.isFetching
            acc.dataRefs.set(`${key}#parent:${childKey}`, s.data as unknown[])
            byParent.set(childKey, s.data as unknown[])
          }
          acc.assembly.set(key, { kind: 'perParent', byParent })
          this.#gatherRelationData(plan.children, acc)
          break
        }
      }
    }

    return acc
  }

  #pendingJunctionAssembly(key: string, junctionItems: unknown[]): AssembledRelationData {
    const previous = this.#lastRelationAssembly?.get(key)
    return {
      kind: 'junction',
      items: previous?.kind === 'junction' ? previous.items : [],
      junctionItems,
    }
  }

  /**
   * Refetch the whole graph. The root and every currently materialized relation leaf
   * are independent store queries, so refreshing only the root can leave relation-only
   * server changes invisible (especially for snapshot queries).
   */
  refetch(): void {
    this.#lifetime.clearFailedReadRetry()
    this.#beginGraphRun()
    this.#root?.refetch(this.#graph('(root)'))
    const seen = new Set<QueryRef<unknown[], unknown, TMeta>>()
    for (const { queryRef, path, role } of this.#queryLeaves()) {
      if (seen.has(queryRef)) continue
      seen.add(queryRef)
      queryRef.refetch({ graph: this.#graph(path, role) })
    }
    this.#scheduleGraphRunCompletion(this.getSnapshot())
  }

  /** Append the next page (paginated queries only; no-op otherwise). */
  loadMore(): void {
    this.#beginGraphRun()
    this.#pagedRoot?.loadMore(this.#graph('(root)'))
    this.#scheduleGraphRunCompletion(this.getSnapshot())
  }

  #setupRoot(): void {
    this.#lifetime.graphStarted(this.#staleTime, this.#host.queryStore.fetchRevision)
    this.#beginGraphRun()
    this.#subscribeToRelationalFilterInvalidations()

    const serviceName = resolveServicePath(this.#schema, this.#ast.service)
    const hasRelations = Object.keys(this.#ast.related).length > 0
    const onChange = () => this.#notifyListeners()
    const onRows = (rows: unknown[]) => {
      // Sync (create/recreate/dispose) relation queries based on current root data.
      // Called on every root success — not just first — so realtime-inserted root
      // entities cause their relations to be fetched.
      if (hasRelations) this.#syncRelations(rows, this.#relationPlans)
    }
    const matcherConfig = hasRelationalFilter(this.#schema, this.#ast)
      ? {
          matcher: this.#createRelationalMatcher(this.#ast),
          matcherKey: `relfilter:${serviceName}:${hashObject(this.#ast.query)}`,
        }
      : {}
    // `.server()`, or relational filters the client can't evaluate locally.
    const rootReasons = rootServerReasons(
      Boolean(this.#ast.server),
      relationalFilterServerReasons(this.#schema, this.#ast),
    )
    const server = rootReasons.length > 0

    if (this.#ast.kind === 'paginate') {
      const { pageSize, includeTotal } = this.#ast
      const pageSource = this.#host.adapter.pageSource?.(serviceName)
      const paginationPlan = planRootPagination(pageSource !== undefined, rootReasons)
      const sequential = paginationPlan.kind === 'sequential'
      const cursorRealtime =
        sequential &&
        pageSource?.cursorStability === 'ordering' &&
        !server &&
        !this.#ast.snapshot &&
        cursorQueryCanKeepPrefix(this.#ast.query)
          ? {
              subscribe: (fn: (event: ProcessedCacheEvent) => void) =>
                this.#host.queryStore.subscribeToProcessedEvents(event => {
                  if (event.serviceName !== serviceName) return
                  // Ignore newly fetch-discovered rows (cold fetch / loadMore); otherwise
                  // loading a page self-reconciles. Fetch updates/removals still flow through
                  // so sort or membership changes reconcile the cursor prefix.
                  if (
                    event.mode === 'server' &&
                    event.source === 'fetch' &&
                    event.type === 'created'
                  ) {
                    return
                  }
                  fn(event)
                }),
              subscribeToInvalidations: (fn: () => void) =>
                this.#host.queryStore.subscribeToRealtimeInvalidations(event => {
                  if (event.serviceName === serviceName) fn()
                }),
              canKeepPrefix: (event: ProcessedCacheEvent) =>
                !server &&
                (event.type === 'patched' || event.type === 'updated') &&
                event.previousItem !== null &&
                cursorQueryInputsUnchanged(this.#ast.query, event.previousItem, event.item),
            }
          : undefined
      const rootGraph = this.#graph('(root)')
      this.#pagedRoot = new PagedQueryRoot<TMeta>({
        pageSize,
        includeTotal: includeTotal,
        sequential,
        realtime: this.#ast.snapshot
          ? 'manual'
          : sequential && !cursorRealtime
            ? 'reconcile'
            : server
              ? 'reconcile'
              : 'merge-or-reconcile',
        staleTime: this.#staleTime,
        ...(rootGraph ? { graph: rootGraph } : {}),
        makePageRef: (pageIndex, after) =>
          this.#query(
            sequential
              ? {
                  serviceName,
                  method: 'find',
                  params: { query: this.#ast.query },
                  page: {
                    limit: pageSize,
                    ...(after !== undefined ? { after } : {}),
                    includeTotal: includeTotal && pageIndex === 0,
                  },
                }
              : {
                  serviceName,
                  method: 'find',
                  params: {
                    query: {
                      ...this.#ast.query,
                      $limit: pageSize,
                      $skip: typeof after === 'number' ? after : pageIndex * pageSize,
                    },
                  },
                },
            {
              realtime: sequential
                ? cursorRealtime
                  ? 'disabled'
                  : !this.#ast.snapshot && pageIndex === 0
                    ? 'refetch'
                    : 'disabled'
                : this.#realtimeMode,
              fetchPolicy: 'swr',
              ...(paginationPlan.server ? { server: true } : {}),
              ...matcherConfig,
            },
          ),
        onRows,
        onChange,
        ...(cursorRealtime ? { cursorRealtime } : {}),
      })
      this.#root = this.#pagedRoot
      this.#scheduleGraphRunCompletion(this.getSnapshot())
      return
    }

    const rootDesc: QueryDescriptor = this.#rootOverride
      ? this.#rootOverride.descriptor
      : this.#ast.kind === 'get'
        ? {
            serviceName,
            method: 'get',
            resourceId: this.#ast.resourceId,
            // `.get(id).where(...)` conditions ride along as params.query to the
            // get endpoint (rare filters, $select, ...).
            ...(Object.keys(this.#ast.query).length > 0
              ? { params: { query: this.#ast.query } }
              : {}),
          }
        : { serviceName, method: 'find', params: { query: this.#ast.query } }

    const rootGraph = this.#graph('(root)')
    this.#root = new SingleQueryRoot<TMeta>({
      queryRef: this.#query(rootDesc, {
        realtime: this.#realtimeMode,
        fetchPolicy: 'swr',
        // .all() fetches every page (rootAllPages — shared with explain()); when
        // unfiltered, success marks the service fully materialized.
        ...(rootAllPages(this.#ast.kind) ? { allPages: true } : {}),
        ...(this.#ast.kind !== 'get' ? matcherConfig : {}),
        ...(server ? { server: true } : {}),
        ...this.#rootOverride?.config,
      }),
      onRows,
      onChange,
      staleTime: this.#staleTime,
      ...(rootGraph ? { graph: rootGraph } : {}),
    })
    this.#scheduleGraphRunCompletion(this.getSnapshot())
  }

  /**
   * Drain ready relation levels until no new work remains. Warm subscriptions can
   * produce rows synchronously; they enqueue the next level instead of recursing.
   * A level queued again while waiting uses its latest parent rows.
   */
  #syncRelations(parentData: unknown[], plans: RelationPlan[]): void {
    if (plans.length === 0) return
    this.#pendingRelationSyncs.set(plans, parentData)
    if (this.#syncingRelations) return
    this.#syncingRelations = true
    try {
      while (this.#pendingRelationSyncs.size > 0) {
        const next = this.#pendingRelationSyncs.entries().next()
        if (next.done) break
        const [readyPlans, rows] = next.value
        this.#pendingRelationSyncs.delete(readyPlans)
        this.#syncRelationLevel(rows, readyPlans)
      }
    } finally {
      this.#syncingRelations = false
      this.#pendingRelationSyncs.clear()
    }
  }

  /**
   * Reconcile subscriptions with the current parent rows at one relation level.
   * New source values grow the subscription in new `$in` chunks; existing chunks
   * stay live. Empty source values settle immediately rather than stay loading.
   * Ready child rows enqueue their nested relation levels through #syncRelations.
   *
   * Three relation kinds are supported:
   * - single-hop 'one' / 'many' queries use `$in` on `destField`, keyed by `sourceField`;
   * - 'embedded' flattens each parent's list of destination ids into the same query,
   *   without a junction;
   * - two-hop 'many' with `via` fetches the junction first, then the destination
   *   using ids collected from the junction.
   * Windowed relations use a separate query per parent instead of a shared fan-in.
   */
  #syncRelationLevel(parentData: unknown[], plans: RelationPlan[]): void {
    for (const plan of plans) {
      switch (plan.kind) {
        case 'missing':
          console.warn(`Relationship "${plan.name}" not found for service "${plan.service}"`)
          if (!this.#relationSubs.has(plan.key)) {
            this.#relationSubs.set(plan.key, { kind: 'empty' })
          }
          break
        case 'junction':
          this.#syncJunctionRelation(parentData, plan)
          break
        case 'perParent':
          this.#syncPerParentRelation(parentData, plan)
          break
        case 'fanIn': {
          let sub = this.#relationSubs.get(plan.key)
          if (sub?.kind !== 'fanIn') {
            sub = { kind: 'fanIn', query: this.#chunkedRelation(plan, plan.destination) }
            this.#relationSubs.set(plan.key, sub)
          }
          this.#syncFanInRelation(parentData, plan, sub.query)
          break
        }
      }
    }
  }

  /** A chunked `$in` hop whose chunks each run as an ordinary relation query. */
  #chunkedRelation(
    plan: Exclude<RelationPlan, { kind: 'missing' }>,
    target: RelationQueryPlan,
    onReady?: () => void,
    role?: 'junction',
  ): ChunkedRelationQuery<TMeta> {
    const query: ChunkedRelationQuery<TMeta> = new ChunkedRelationQuery(
      values => this.#query(target.descriptor({ $in: values }), target.config),
      (queryRef, onSuccess) =>
        subscribeAndSeed(
          queryRef,
          onSuccess,
          () => this.#notifyListeners(),
          this.#staleTime,
          this.#graph(plan.key, role),
        ),
      row => getFieldValue(row, target.field),
      () => (onReady ? onReady() : this.#syncNestedFanIn(query, plan)),
    )
    return query
  }

  /**
   * Nested relations follow the rows of every referenced id, once each chunk has
   * produced rows.
   */
  #syncNestedFanIn(
    query: ChunkedRelationQuery<TMeta>,
    plan: Exclude<RelationPlan, { kind: 'missing' }>,
  ): void {
    if (plan.children.length === 0) return
    const rows = query.readyRows()
    if (rows) this.#syncRelations(rows, plan.children)
  }

  /** Sync a fan-in's chunks, whether owned by the root map or a junction. */
  #syncFanInRelation(
    parentData: unknown[],
    plan: Exclude<RelationPlan, { kind: 'missing' }>,
    query: ChunkedRelationQuery<TMeta>,
  ): void {
    const relDef = plan.definition
    // Collect the set of ids we need to IN(...) for this relation. For 'embedded' the
    // parent's sourceField is itself a list — flat-map across parents.
    if (relDef.cardinality === 'embedded') {
      const all: (string | number)[] = []
      for (const item of parentData) {
        const list = embeddedIds(item, plan)
        if (list) for (const v of list) all.push(v)
      }
      query.sync(sourceSet(all))
    } else {
      query.sync(uniqueSourceValues(parentData, relDef.sourceField))
    }
    // Also covers an unchanged id set whose chunks already resolved: their nested
    // relations still need syncing.
    this.#syncNestedFanIn(query, plan)
  }

  #syncPerParentRelation(
    parentData: unknown[],
    plan: Exclude<RelationPlan, { kind: 'missing' }>,
  ): void {
    const { definition: relDef, key } = plan
    const filters = new Map<string, string | number | { $in: (string | number)[] }>()
    for (const item of parentData) {
      const source = perParentSource(item, relDef)
      if (source) filters.set(source.key, source.filter)
    }
    const newSourceKey = JSON.stringify([...filters.keys()].sort())

    const existing = this.#relationSubs.get(key)
    if (existing?.kind === 'perParent' && existing.sourceKey === newSourceKey) {
      this.#syncNestedWindowedRelationIfReady(existing, plan)
      return
    }

    if (existing && existing.kind !== 'perParent') this.#disposeRelationSub(existing)

    if (filters.size === 0) {
      if (existing?.kind === 'perParent') this.#disposeRelationSub(existing)
      this.#relationSubs.set(key, { kind: 'empty' })
      if (plan.children.length > 0) this.#syncRelations([], plan.children)
      return
    }

    if (
      filters.size > WINDOWED_RELATION_FANOUT_WARN_THRESHOLD &&
      !this.#fanOutWarnedKeys.has(key)
    ) {
      this.#fanOutWarnedKeys.add(key)
      console.warn(
        `figbird: windowed relation "${key}" on service "${this.#ast.service}" is fanning out ` +
          `${filters.size} per-parent queries (one per parent, because per-parent ` +
          '$limit/$skip windows cannot be expressed as a single find). For list screens, ' +
          'consider a server-materialized id-list field declared with the `embed` relation ' +
          'kind instead — it collapses this to one batched IN(...) fetch.',
      )
    }

    const entry: Extract<RelationSub<TMeta>, { kind: 'perParent' }> = existing?.kind === 'perParent'
      ? existing
      : { kind: 'perParent', sourceKey: newSourceKey, children: new Map() }
    entry.sourceKey = newSourceKey
    const previousChildren = entry.children
    entry.children = new Map()
    this.#relationSubs.set(key, entry)

    for (const [childKey, filter] of filters) {
      const retained = previousChildren.get(childKey)
      if (retained) {
        entry.children.set(childKey, retained)
        continue
      }
      const queryRef = this.#query(plan.destination.descriptor(filter), plan.destination.config)
      const unsub = queryRef.subscribe(
        state => {
          if (state.status === 'success') {
            this.#syncNestedWindowedRelationIfReady(entry, plan)
          }
          this.#notifyListeners()
        },
        { staleTime: this.#staleTime, graph: this.#graph(key) },
      )

      entry.children.set(childKey, { queryRef, unsub })
    }

    for (const [childKey, child] of previousChildren) {
      if (!entry.children.has(childKey)) child.unsub()
    }
    this.#syncNestedWindowedRelationIfReady(entry, plan)
  }

  #syncNestedWindowedRelationIfReady(
    sub: RelationSub<TMeta> & { kind: 'perParent' },
    plan: Exclude<RelationPlan, { kind: 'missing' }>,
  ): void {
    if (plan.children.length === 0) return
    const childData = this.#perParentDataIfReady(sub)
    if (childData) {
      this.#syncRelations(childData, plan.children)
    }
  }

  /**
   * Sync a two-hop `many` relation (junction-table many-to-many).
   *
   * Phase 1: collect parent ids from `via.sourceField`, fetch the junction with
   *   `WHERE via.destField IN (parentIds)` (plus any `via.query`).
   * Phase 2: when the junction resolves, collect dest ids from `relDef.sourceField`
   *   on the junction items and fetch the destination with
   *   `WHERE relDef.destField IN (destIds)` (plus `relDef.query` and `relAST.query`).
   */
  #syncJunctionRelation(
    parentData: unknown[],
    plan: Extract<RelationPlan, { kind: 'junction' }>,
  ): void {
    let sub = this.#relationSubs.get(plan.key)
    if (sub?.kind !== 'junction') {
      // The junction never windows from the consumer's API surface; it must be
      // exhaustive for the parents we asked about so assembly doesn't drop edges.
      const entry: Extract<RelationSub<TMeta>, { kind: 'junction' }> = {
        kind: 'junction',
        junction: this.#chunkedRelation(
          plan,
          plan.junction,
          () => this.#syncDestFromJunction(entry, plan),
          'junction',
        ),
        destination: null,
      }
      sub = entry
      this.#relationSubs.set(plan.key, sub)
    }
    sub.junction.sync(uniqueSourceValues(parentData, plan.definition.via!.sourceField))
    this.#syncDestFromJunction(sub, plan)
  }

  #syncDestFromJunction(
    sub: Extract<RelationSub<TMeta>, { kind: 'junction' }>,
    plan: Extract<RelationPlan, { kind: 'junction' }>,
  ): void {
    const junctionItems = sub.junction.readyRows()
    if (!junctionItems) return
    sub.destination ??= this.#chunkedRelation(plan, plan.destination)
    this.#syncFanInRelation(junctionItems, plan, sub.destination)
  }

  #perParentDataIfReady(sub: RelationSub<TMeta> & { kind: 'perParent' }): unknown[] | null {
    const rows: unknown[] = []
    for (const child of sub.children.values()) {
      const state = child.queryRef.getSnapshot()
      if (state?.status !== 'success') return null
      rows.push(...(state.data as unknown[]))
    }
    return rows
  }

  #disposeRelationSub(sub: RelationSub<TMeta>): void {
    switch (sub.kind) {
      case 'empty':
        return
      case 'fanIn':
        sub.query.dispose()
        return
      case 'junction':
        sub.junction.dispose()
        sub.destination?.dispose()
        return
      case 'perParent':
        for (const child of sub.children.values()) {
          child.unsub()
        }
        return
    }
  }

  #subscribeToRelationalFilterInvalidations(): void {
    if (this.#ast.snapshot) return
    if (this.#processedEventUnsub) return
    const targets: Array<{
      servicePath: string
      dependencies: RelationalFilterDependency[]
      reconcile: () => void
      root: boolean
    }> = []
    const add = (service: string, query: unknown, reconcile: () => void, root = false) => {
      const dependencies = collectRelationalFilterDependencies(this.#schema, service, query)
      if (dependencies.length) {
        targets.push({
          servicePath: resolveServicePath(this.#schema, service),
          dependencies,
          reconcile,
          root,
        })
      }
    }
    add(this.#ast.service, this.#ast.query, () => this.#root?.reconcile(), true)
    const visit = (plans: RelationPlan[]) => {
      for (const plan of plans) {
        if (plan.kind === 'missing') continue
        add(plan.destination.service, plan.destination.query, () => {
          for (const { queryRef, path, role } of this.#queryLeaves()) {
            if (path === plan.key && !role) queryRef.reconcile()
          }
        })
        if (plan.kind === 'junction') {
          add(plan.junction.service, plan.junction.query, () => {
            for (const { queryRef, path, role } of this.#queryLeaves()) {
              if (path === plan.key && role === 'junction') queryRef.reconcile()
            }
          })
        }
        visit(plan.children)
      }
    }
    visit(this.#relationPlans)
    if (!targets.length) return

    const store = this.#host.queryStore
    const services = new Set(
      targets.flatMap(target => target.dependencies.map(dep => dep.serviceName)),
    )
    const releases = Array.from(services, service => store.ensureRealtimeSubscription(service))

    // Batch invalidations before looking up the live leaves: a parent update in
    // the same batch may have replaced the per-parent refs or the fan-in chunks.
    const pending = new Set<() => void>()
    const queue = (reconcile: () => void) => {
      if (!pending.size)
        queueMicrotask(() => {
          const batch = [...pending]
          pending.clear()
          if (this.#lifetime.owners.size) for (const run of batch) run()
        })
      pending.add(reconcile)
    }

    const unsubscribeEvents = store.subscribeToProcessedEvents(event => {
      for (const target of targets) {
        if (!shouldRefetchRelationalFilterQuery(target.servicePath, target.dependencies, event))
          continue
        if (event.mode === 'server') {
          queue(target.reconcile)
        } else if (target.root) {
          // Only the root has a matcher that can evaluate a projected relation locally.
          const laneKeys =
            event.mode === 'optimistic' ? new Set([event.mutationLaneKey]) : new Set<string>()
          for (const queryId of this.#root?.queryIds() ?? []) store.reapplyQuery(queryId, laneKeys)
        }
      }
    })
    const unsubscribeInvalidations = store.subscribeToRealtimeInvalidations(event => {
      for (const target of targets) {
        if (target.dependencies.some(dep => dep.serviceName === event.serviceName))
          queue(target.reconcile)
      }
    })
    const unsubscribeSettlements = store.subscribeToProjectionSettlements(event => {
      for (const target of targets) {
        if (shouldRefetchRelationalFilterQuery(target.servicePath, target.dependencies, event))
          queue(target.reconcile)
      }
    })
    this.#processedEventUnsub = () => {
      pending.clear()
      unsubscribeEvents()
      unsubscribeInvalidations()
      unsubscribeSettlements()
      for (const release of releases) release()
    }
  }

  #createRelationalMatcher(ast: QueryAST): (query: unknown) => (item: unknown) => MatchResult {
    const serviceName = resolveServicePath(this.#schema, ast.service)
    return query =>
      createRelationalFilterMatcher(
        this.#schema,
        () => this.#host.getState(),
        (service, field) => this.#host.adapter.isIdField?.(service, field) ?? false,
        ast.service,
        query,
        filters =>
          this.#host.adapter.matcher(filters as TQuery | undefined, undefined, { serviceName }),
      )
  }

  #notifyListeners(): void {
    // Compute snapshot once and cache it
    const snapshot = this.getSnapshot()
    // An armed retry belongs to the failure a reader saw. Once the query has moved on,
    // for example through a service-wide refetch, a later failure is a new one.
    if (snapshot.status !== 'error') this.#lifetime.clearFailedReadRetry()
    this.#settleSuspense(snapshot)
    // Notify all listeners with the cached snapshot
    for (const listener of this.#lifetime.owners.keys()) {
      listener(snapshot)
    }
    this.#scheduleGraphRunCompletion(snapshot)
  }

  #scheduleGraphRunCompletion(snapshot: RelationalQueryState<T>): void {
    if (!this.#graphRunId || snapshot.isFetching || this.#graphCompletionScheduled) return
    const runId = this.#graphRunId
    this.#graphCompletionScheduled = true
    queueMicrotask(() => {
      this.#graphCompletionScheduled = false
      if (this.#graphRunId !== runId) return
      const current = this.getSnapshot()
      if (!current.isFetching) this.#graphRunId = null
    })
  }

  /**
   * Settle the suspense promise on first success/error. After that it stays settled —
   * subsequent transitions back to loading (e.g. a manual refetch) do not re-suspend
   * because the keep-previous-data contract in the hook handles them without throwing.
   */
  #settleSuspense(snapshot: RelationalQueryState<T>): void {
    if (snapshot.status !== 'success' && snapshot.status !== 'error') return
    const wasPending = this.#lifetime.settleSuspense(
      snapshot.status === 'error' ? snapshot.error : null,
    )
    if (wasPending) this.#onIdle?.()
  }

  /**
   * Called by React hooks when a suspense-started render is abandoned before commit.
   * No subscriber ever attaches in that path, so the listener-count eviction can't
   * fire. Deferring by a microtask (the same trick subscribe teardown uses) lets any
   * component that *did* commit cancel the eviction by holding a subscription; after
   * eviction, a retry interns a fresh ref and cold-starts.
   */
  retryColdStart(): boolean {
    if (this.getSnapshot().status !== 'error' || !this.#lifetime.consumeFailedReadRetry())
      return false
    this.refetch()
    return true
  }

  releaseColdStart(observed = true): void {
    if (this.getSnapshot().status === 'error') {
      const stillFailed = () => this.getSnapshot().status === 'error'
      const abandon = () => this.#cleanup()
      // Only a reader that threw the failure to its boundary may arm a retry. If no
      // reader in a parallel group has rendered the failure yet, leave an unowned error
      // in place too so a slow render still throws it instead of restarting on its own.
      if (observed) {
        this.#coldReadGroup.observed = true
        this.#lifetime.failedReadObserved(stillFailed, abandon)
      } else if (this.#coldReadGroup.observed) {
        // Another member of this parallel group already threw to the boundary, so arm a
        // retry (if held) or abandon (if unowned) so the boundary reset retries this too.
        this.#lifetime.failedReadObserved(stillFailed, abandon)
      }
      return
    }
    if (this.#lifetime.canAbandon()) this.#scheduleCleanup()
  }

  /**
   * Returns a promise suitable for throwing from a React Suspense boundary. Resolves on
   * first successful data, rejects on first error. After the first settle, returns an
   * already-resolved promise — callers that still see a loading/error state should defer
   * to the keep-previous-data path rather than throwing again.
   */
  suspensePromise(): Promise<void> {
    // A cold refetch needs a pending promise rather than the earlier failure's settled read.
    if (
      this.getSnapshot().status === 'loading' &&
      this.#lifetime.reads.get('root')?.status === 'settled'
    ) {
      this.#lifetime.releaseRead('root')
    }
    return this.#lifetime.suspensePromise(() => {
      if (!this.#root) this.#setupRoot()
      this.#settleSuspense(this.getSnapshot())
    })
  }

  /** @internal Protect uncommitted reads before budget-driven eviction. */
  retainRenderRead(onExpire: () => void): void {
    this.#lifetime.retainRenderRead(() => this.#handleLeaseExpired(onExpire))
  }

  #handleLeaseExpired(fallback: () => void): void {
    if (!this.#lifetime.owned && this.getSnapshot().status === 'error') {
      this.#cleanup()
    } else {
      fallback()
    }
  }

  canEvictAbandonedRead(): boolean {
    return this.#lifetime.canEvict()
  }

  evictAbandonedRead(): boolean {
    if (!this.canEvictAbandonedRead()) return false
    this.#cleanup()
    return true
  }

  /** @internal Release readers and pending Suspense work when the instance closes. */
  dispose(): void {
    this.#lifetime.dispose()
    this.#cleanup()
  }

  #cleanup(): void {
    this.#root?.teardown()
    this.#root = null
    this.#pagedRoot = null
    this.#processedEventUnsub?.()
    this.#processedEventUnsub = null
    for (const sub of this.#relationSubs.values()) {
      this.#disposeRelationSub(sub)
    }
    this.#relationSubs.clear()
    this.#pendingRelationSyncs.clear()
    this.#lastSnapshot = null
    this.#lastWrappedSnapshot = null
    this.#lastWrappedInner = null
    this.#lastRootData = null
    this.#lastRelationData.clear()
    this.#lastRelationAssembly = null
    this.#lastGatherWasPartial = false
    this.#assembleRelations = null
    this.#staleTime = 0
    this.#lifetime.reset()
    this.#onEvict?.()
  }
}

/**
 * Combine several refs' cold-start promises into one aggregate suspension for a
 * multi-query hook. Calling `suspensePromise()` on each ref materializes its root, so
 * every fetch starts before the aggregate is thrown — the parallelism a multi-query
 * hook exists for. If the set fails, every started ref is released once the whole set
 * has settled, deferred a tick so a committed subscriber (or an error render that
 * releases errored refs itself) wins the race. That defer-so-a-committer-can-cancel
 * ordering is the same contract as `releaseColdStart`/`#scheduleCleanup` — owned here,
 * next to that contract, so hooks don't re-encode it with their own timers.
 */
export function suspensePromiseAll(
  refs: readonly {
    suspensePromise(): Promise<void>
    releaseColdStart(observed?: boolean): void
    setColdReadGroup(group: ColdReadGroup): void
  }[],
): Promise<unknown> {
  const group: ColdReadGroup = { observed: false }
  for (const ref of refs) ref.setColdReadGroup(group)
  const promises = refs.map(ref => ref.suspensePromise())
  const aggregate = Promise.all(promises)
  void aggregate.catch(() => {
    void Promise.allSettled(promises).then(() => {
      setTimeout(() => {
        // No reader has thrown these failures yet; the hook reports the one it throws.
        for (const ref of refs) ref.releaseColdStart(false)
      }, 0)
    })
  })
  return aggregate
}
