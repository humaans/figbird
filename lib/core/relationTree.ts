import { ChunkedRelationQuery, type ChunkedRelationSnapshot } from './relationChunks.js'
import type { RelationPlan, RelationQueryPlan } from './relationPlan.js'
import type { QueryRef } from './queryRef.js'
import type { QueryLifecycleConfig } from './queryIdentity.js'
import type { QueryConfig, QueryDescriptor, QueryGraphRef } from './queryTypes.js'
import { subscribeAndSeed } from './relationalQueryRoots.js'
import {
  embeddedIds,
  perParentSource,
  sourceSet,
  uniqueSourceValues,
  type AssembledRelationData,
} from './relationalAssembly.js'
import { getFieldValue } from './relationalFilters.js'

// Above this many parents, a windowed relation's per-parent queries are almost
// certainly the wrong shape (N requests for one screen) — warn and point at embed.
const WINDOWED_RELATION_FANOUT_WARN_THRESHOLD = 10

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

/** One materialized store-level query backing a relation node. */
export interface RelationLeaf<TMeta extends Record<string, unknown>> {
  queryRef: QueryRef<unknown[], unknown, TMeta>
  path: string
  role?: 'junction'
}

/** Result of gathering every relation's current data ahead of assembly. */
export interface GatherResult {
  kind: 'ready' | 'loading' | 'error'
  error: Error | null
  isFetching: boolean
  /** Data refs keyed for change detection (includes junction/per-parent sub-keys). */
  dataRefs: Map<string, unknown[] | null>
  /** Ready node data shaped for the pure assembly pass. */
  assembly: Map<string, AssembledRelationData>
}

export interface RelationTreeHost<TMeta extends Record<string, unknown>> {
  readonly rootService: string
  query(
    desc: QueryDescriptor,
    config: QueryConfig<unknown, unknown> & QueryLifecycleConfig,
  ): QueryRef<unknown[], unknown, TMeta>
  staleTime(): number
  /** Whether the relational query is still in use; see `QueryExecutionOptions.holdsRetry`. */
  holdsRetry(): boolean
  graph(path: string, role?: QueryGraphRef['role']): QueryGraphRef | undefined
  onChange(): void
}

/**
 * Owns the live subscription tree for a relational query's `.related()` branches:
 * fan-in `$in` chunks, two-hop junctions, and per-parent windowed queries.
 */
export class RelationTree<TMeta extends Record<string, unknown>> {
  readonly #host: RelationTreeHost<TMeta>
  // Per-relation state, keyed by dotted relation path (e.g. "comments" or
  // "comments.reactions"). A relation is "synced" once its entry exists here — even a
  // kind:'empty' entry counts, so loading detection doesn't hang on empty relations.
  readonly #subs = new Map<string, RelationSub<TMeta>>()
  // Relation keys that already produced a fan-out warning — warn once per relation.
  readonly #fanOutWarnedKeys = new Set<string>()
  readonly #pendingSyncs = new Map<RelationPlan[], unknown[]>()
  #syncing = false

  constructor(host: RelationTreeHost<TMeta>) {
    this.#host = host
  }

  *leaves(): Generator<RelationLeaf<TMeta>> {
    for (const [path, sub] of this.#subs) {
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

  /**
   * Walk the compiled plan collecting every relation's current data. Loading and errors
   * are aggregate state, not short-circuits: ready siblings and parent edges remain
   * available for assembly while one leaf settles. The caller overlays this partial
   * assembly onto the previous one, giving relational queries node-level SWR rather
   * than rolling the entire graph back.
   */
  gather(
    plans: RelationPlan[],
    previousAssembly: ReadonlyMap<string, AssembledRelationData> | null,
  ): GatherResult {
    return this.#gather(plans, previousAssembly, {
      kind: 'ready',
      error: null,
      isFetching: false,
      dataRefs: new Map(),
      assembly: new Map(),
    })
  }

  #gather(
    plans: RelationPlan[],
    previousAssembly: ReadonlyMap<string, AssembledRelationData> | null,
    acc: GatherResult,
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
      const sub = this.#subs.get(key)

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
          this.#gather(plan.children, previousAssembly, acc)
          break
        }
        case 'junction': {
          const js = sub.junction.snapshot()
          track(js)
          acc.dataRefs.set(`${key}#junction`, js.rows)
          if (!sub.destination) {
            acc.dataRefs.set(key, null)
            acc.assembly.set(key, this.#pendingJunctionAssembly(previousAssembly, key, js.rows))
            loading()
            continue
          }
          const ds = sub.destination.snapshot()
          track(ds)
          acc.dataRefs.set(key, ds.rows)
          acc.assembly.set(key, { kind: 'junction', items: ds.rows, junctionItems: js.rows })
          this.#gather(plan.children, previousAssembly, acc)
          break
        }
        case 'perParent': {
          acc.dataRefs.set(key, null)
          const previous = previousAssembly?.get(key)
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
          this.#gather(plan.children, previousAssembly, acc)
          break
        }
      }
    }

    return acc
  }

  /**
   * Drain ready relation levels until no new work remains. Warm subscriptions can
   * produce rows synchronously; they enqueue the next level instead of recursing.
   * A level queued again while waiting uses its latest parent rows.
   */
  sync(parentData: unknown[], plans: RelationPlan[]): void {
    if (plans.length === 0) return
    this.#pendingSyncs.set(plans, parentData)
    if (this.#syncing) return
    this.#syncing = true
    try {
      while (this.#pendingSyncs.size > 0) {
        const next = this.#pendingSyncs.entries().next()
        if (next.done) break
        const [readyPlans, rows] = next.value
        this.#pendingSyncs.delete(readyPlans)
        this.#syncLevel(rows, readyPlans)
      }
    } finally {
      this.#syncing = false
      this.#pendingSyncs.clear()
    }
  }

  dispose(): void {
    for (const sub of this.#subs.values()) {
      this.#disposeSub(sub)
    }
    this.#subs.clear()
    this.#pendingSyncs.clear()
  }

  #pendingJunctionAssembly(
    previousAssembly: ReadonlyMap<string, AssembledRelationData> | null,
    key: string,
    junctionItems: unknown[],
  ): AssembledRelationData {
    const previous = previousAssembly?.get(key)
    return {
      kind: 'junction',
      items: previous?.kind === 'junction' ? previous.items : [],
      junctionItems,
    }
  }

  #syncLevel(parentData: unknown[], plans: RelationPlan[]): void {
    for (const plan of plans) {
      switch (plan.kind) {
        case 'missing':
          console.warn(`Relationship "${plan.name}" not found for service "${plan.service}"`)
          if (!this.#subs.has(plan.key)) {
            this.#subs.set(plan.key, { kind: 'empty' })
          }
          break
        case 'junction':
          this.#syncJunction(parentData, plan)
          break
        case 'perParent':
          this.#syncPerParent(parentData, plan)
          break
        case 'fanIn': {
          let sub = this.#subs.get(plan.key)
          if (sub?.kind !== 'fanIn') {
            sub = { kind: 'fanIn', query: this.#chunked(plan, plan.destination) }
            this.#subs.set(plan.key, sub)
          }
          this.#syncFanIn(parentData, plan, sub.query)
          break
        }
      }
    }
  }

  /** A chunked `$in` hop whose chunks each run as an ordinary relation query. */
  #chunked(
    plan: Exclude<RelationPlan, { kind: 'missing' }>,
    target: RelationQueryPlan,
    onReady?: () => void,
    role?: 'junction',
  ): ChunkedRelationQuery<TMeta> {
    const query: ChunkedRelationQuery<TMeta> = new ChunkedRelationQuery(
      values => this.#host.query(target.descriptor({ $in: values }), target.config),
      (queryRef, onSuccess) =>
        subscribeAndSeed(queryRef, onSuccess, () => this.#host.onChange(), {
          staleTime: this.#host.staleTime(),
          graph: this.#host.graph(plan.key, role),
          holdsRetry: () => this.#host.holdsRetry(),
        }),
      row => getFieldValue(row, target.field),
      () => (onReady ? onReady() : this.#syncNestedFanIn(query, plan)),
    )
    return query
  }

  #syncNestedFanIn(
    query: ChunkedRelationQuery<TMeta>,
    plan: Exclude<RelationPlan, { kind: 'missing' }>,
  ): void {
    if (plan.children.length === 0) return
    const rows = query.readyRows()
    if (rows) this.sync(rows, plan.children)
  }

  #syncFanIn(
    parentData: unknown[],
    plan: Exclude<RelationPlan, { kind: 'missing' }>,
    query: ChunkedRelationQuery<TMeta>,
  ): void {
    const relDef = plan.definition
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

  #syncPerParent(parentData: unknown[], plan: Exclude<RelationPlan, { kind: 'missing' }>): void {
    const { definition: relDef, key } = plan
    const filters = new Map<string, string | number | { $in: (string | number)[] }>()
    for (const item of parentData) {
      const source = perParentSource(item, relDef)
      if (source) filters.set(source.key, source.filter)
    }
    const newSourceKey = JSON.stringify([...filters.keys()].sort())

    const existing = this.#subs.get(key)
    if (existing?.kind === 'perParent' && existing.sourceKey === newSourceKey) {
      this.#syncNestedPerParentIfReady(existing, plan)
      return
    }

    if (existing && existing.kind !== 'perParent') this.#disposeSub(existing)

    if (filters.size === 0) {
      if (existing?.kind === 'perParent') this.#disposeSub(existing)
      this.#subs.set(key, { kind: 'empty' })
      if (plan.children.length > 0) this.sync([], plan.children)
      return
    }

    if (
      filters.size > WINDOWED_RELATION_FANOUT_WARN_THRESHOLD &&
      !this.#fanOutWarnedKeys.has(key)
    ) {
      this.#fanOutWarnedKeys.add(key)
      console.warn(
        `figbird: windowed relation "${key}" on service "${this.#host.rootService}" is fanning out ` +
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
    this.#subs.set(key, entry)

    for (const [childKey, filter] of filters) {
      const retained = previousChildren.get(childKey)
      if (retained) {
        entry.children.set(childKey, retained)
        continue
      }
      const queryRef = this.#host.query(
        plan.destination.descriptor(filter),
        plan.destination.config,
      )
      const unsub = queryRef.subscribe(
        state => {
          if (state.status === 'success') {
            this.#syncNestedPerParentIfReady(entry, plan)
          }
          this.#host.onChange()
        },
        {
          staleTime: this.#host.staleTime(),
          graph: this.#host.graph(key),
          holdsRetry: () => this.#host.holdsRetry(),
        },
      )

      entry.children.set(childKey, { queryRef, unsub })
    }

    for (const [childKey, child] of previousChildren) {
      if (!entry.children.has(childKey)) child.unsub()
    }
    this.#syncNestedPerParentIfReady(entry, plan)
  }

  #syncNestedPerParentIfReady(
    sub: RelationSub<TMeta> & { kind: 'perParent' },
    plan: Exclude<RelationPlan, { kind: 'missing' }>,
  ): void {
    if (plan.children.length === 0) return
    const childData = this.#perParentDataIfReady(sub)
    if (childData) {
      this.sync(childData, plan.children)
    }
  }

  #syncJunction(parentData: unknown[], plan: Extract<RelationPlan, { kind: 'junction' }>): void {
    let sub = this.#subs.get(plan.key)
    if (sub?.kind !== 'junction') {
      // The junction never windows from the consumer's API surface; it must be
      // exhaustive for the parents we asked about so assembly doesn't drop edges.
      const entry: Extract<RelationSub<TMeta>, { kind: 'junction' }> = {
        kind: 'junction',
        junction: this.#chunked(
          plan,
          plan.junction,
          () => this.#syncDestFromJunction(entry, plan),
          'junction',
        ),
        destination: null,
      }
      sub = entry
      this.#subs.set(plan.key, sub)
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
    sub.destination ??= this.#chunked(plan, plan.destination)
    this.#syncFanIn(junctionItems, plan, sub.destination)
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

  #disposeSub(sub: RelationSub<TMeta>): void {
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
}
