import type { QueryAST } from './queryBuilder.js'
import type { RelationLeaf } from './relationTree.js'
import type { RelationPlan } from './relationPlan.js'
import type {
  ProcessedCacheEvent,
  ProcessedProjectionEvent,
  QueryChange,
  QueryInvalidation,
  RealtimeInvalidation,
} from './queryTypes.js'
import {
  planRelationalFilters,
  shouldRefetchRelationalFilterQuery,
  type RelationalFilterDependency,
} from './relationalFilters.js'
import { resolveServicePath, type Schema } from './schema.js'

type Reconcile = (changes: readonly QueryChange[]) => void

export interface RelationalFilterInvalidationStore {
  subscribeToProcessedEvents(fn: (event: ProcessedCacheEvent) => void): () => void
  subscribeToInvalidations(fn: (event: QueryInvalidation) => void): () => void
  subscribeToRealtimeInvalidations(fn: (event: RealtimeInvalidation) => void): () => void
  subscribeToProjectionSettlements(fn: (event: ProcessedProjectionEvent) => void): () => void
  ensureRealtimeSubscription(serviceName: string): () => void
  reapplyQuery(queryId: string, event: ProcessedCacheEvent): void
}

/**
 * Subscribe a relational query (root + relation branches) to realtime and
 * projection invalidations for every dotted relational filter it declares.
 * Returns an unsubscribe handle, or `null` when no relational filters exist.
 */
export function subscribeRelationalFilterInvalidations<TMeta extends Record<string, unknown>>({
  schema,
  ast,
  relationPlans,
  rootDependencies,
  localOperators,
  store,
  isOwned,
  reconcileRoot,
  rootQueryIds,
  leaves,
}: {
  schema: Schema
  ast: QueryAST
  relationPlans: RelationPlan[]
  rootDependencies: RelationalFilterDependency[]
  localOperators: ReadonlySet<string>
  store: RelationalFilterInvalidationStore
  isOwned: () => boolean
  reconcileRoot: Reconcile
  rootQueryIds: () => readonly string[]
  leaves: () => Iterable<RelationLeaf<TMeta>>
}): (() => void) | null {
  if (ast.snapshot) return null

  const targets: Array<{
    servicePath: string
    dependencies: RelationalFilterDependency[]
    reconcile: Reconcile
    root: boolean
  }> = []

  const add = (
    service: string,
    dependencies: RelationalFilterDependency[],
    reconcile: Reconcile,
    root = false,
  ) => {
    if (dependencies.length) {
      targets.push({
        servicePath: resolveServicePath(schema, service),
        dependencies,
        reconcile,
        root,
      })
    }
  }

  add(ast.service, rootDependencies, reconcileRoot, true)
  const visit = (plans: RelationPlan[]) => {
    for (const plan of plans) {
      if (plan.kind === 'missing') continue
      const destination = planRelationalFilters(
        schema,
        plan.destination,
        plan.children,
        localOperators,
      )
      add(plan.destination.service, destination.dependencies, changes => {
        for (const { queryRef, path, role } of leaves()) {
          if (path === plan.key && !role) queryRef.reconcile(changes)
        }
      })
      if (plan.kind === 'junction') {
        const junction = planRelationalFilters(schema, plan.junction, [], localOperators)
        add(plan.junction.service, junction.dependencies, changes => {
          for (const { queryRef, path, role } of leaves()) {
            if (path === plan.key && role === 'junction') queryRef.reconcile(changes)
          }
        })
      }
      visit(plan.children)
    }
  }
  visit(relationPlans)
  if (!targets.length) return null

  const services = new Set(
    targets.flatMap(target => target.dependencies.map(dep => dep.serviceName)),
  )
  const releases = Array.from(services, service => store.ensureRealtimeSubscription(service))

  // Batch invalidations before looking up the live leaves: a parent update in
  // the same batch may have replaced the per-parent refs or the fan-in chunks.
  const pending = new Map<Reconcile, QueryChange[]>()
  const queue = (reconcile: Reconcile, change: QueryChange) => {
    if (!pending.size) {
      queueMicrotask(() => {
        const batch = [...pending]
        pending.clear()
        if (isOwned()) for (const [run, changes] of batch) run(changes)
      })
    }
    pending.set(reconcile, [...(pending.get(reconcile) ?? []), change])
  }

  const unsubscribeEvents = store.subscribeToProcessedEvents(event => {
    for (const target of targets) {
      if (!shouldRefetchRelationalFilterQuery(target.servicePath, target.dependencies, event))
        continue
      if (event.mode === 'server') {
        // Discovering rows while loading this graph must not restart its own
        // fetch, including when the relation points back to the root service.
        if (event.type === 'created' && event.fetchQueryId) {
          if (rootQueryIds().includes(event.fetchQueryId)) return
          for (const leaf of leaves()) if (leaf.queryRef.hash() === event.fetchQueryId) return
        }
        queue(target.reconcile, event)
      } else if (target.root) {
        // Only the root has a matcher that can evaluate a projected relation locally.
        for (const queryId of rootQueryIds()) store.reapplyQuery(queryId, event)
      }
    }
  })
  const unsubscribeInvalidations = store.subscribeToInvalidations(event => {
    for (const target of targets) {
      if (event.mode === 'service' && event.serviceName === target.servicePath) continue
      if (target.dependencies.some(dep => dep.serviceName === event.serviceName))
        queue(target.reconcile, event)
    }
  })
  const unsubscribeSettlements = store.subscribeToProjectionSettlements(event => {
    for (const target of targets) {
      if (shouldRefetchRelationalFilterQuery(target.servicePath, target.dependencies, event))
        queue(target.reconcile, event)
    }
  })

  return () => {
    pending.clear()
    unsubscribeEvents()
    unsubscribeInvalidations()
    unsubscribeSettlements()
    for (const release of releases) release()
  }
}
