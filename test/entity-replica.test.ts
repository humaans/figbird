import test from 'ava'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib/index.js'
import { EntityReplica, replicaOf } from '../lib/core/entityReplica.js'
import type { ProcessedCacheEvent } from '../lib/core/queryTypes.js'
import { flushTasks } from './clock.js'
import { mockFeathers, waitFor, type TestItem } from './helpers.js'

interface Note extends TestItem {
  id: number
  title: string
  count: number
  updatedAt: number
}

const getId = (item: unknown) =>
  item && typeof item === 'object' && 'id' in item ? (item as { id: number }).id : undefined
const isItemStale = (curr: unknown, next: unknown) =>
  (next as Note).updatedAt < (curr as Note).updatedAt

function assertReplicaInvariants(
  t: {
    deepEqual: (a: unknown, b: unknown, msg?: string) => void
    is: (a: unknown, b: unknown, msg?: string) => void
  },
  replica: EntityReplica,
) {
  const keys = new Set([
    ...replica.bases.keys(),
    ...replica.overlay.keys(),
    ...replica.visible.keys(),
  ])
  for (const key of keys) {
    const overlay = replica.overlay.get(key)
    const expected = overlay
      ? overlay.kind === 'delete'
        ? undefined
        : overlay.item
      : replica.getBase(key)
    t.is(replica.getProjected(key), expected, `projection for ${key}`)
    const shared = !replica.bases.get(key)?.accepted
    t.is(replica.visible.get(key), shared ? expected : undefined, `shared value for ${key}`)
  }
}

test('EntityReplica: only a confirmed record establishes freshness and supersedes an accepted input', t => {
  const replica = new EntityReplica()
  const draft = { id: 1, title: 'Draft' }
  const complete = { ...draft, count: 0, updatedAt: 1 }
  t.true(
    replica.stageBatchCreate({
      mode: 'optimistic',
      serviceName: 'notes',
      type: 'created',
      itemId: '1',
      item: draft,
      previousItem: null,
      mutationLaneKey: 'notes/1',
    }),
  )
  t.is(replica.accepted('1'), undefined)
  assertReplicaInvariants(t, replica)
  const sentAt = replica.stamp()
  t.true(replica.settleBatchCreate('1', draft, 'accepted'))
  t.true(replica.accepted('1')!.at > sentAt)
  t.false(replica.confirmedSince('1', sentAt))
  t.false(replica.isCurrent('1'))
  t.is(replica.getSynced('1'), undefined)
  t.is(replica.getProjected('1'), draft)
  assertReplicaInvariants(t, replica)
  replica.writeSynced('1', complete)
  t.false(replica.settleBatchCreate('1', draft, 'rejected'))
  t.true(replica.isCurrent('1'))
  t.is(replica.getSynced('1'), complete)
  assertReplicaInvariants(t, replica)
  replica.forget('1')
  t.is(replica.getProjected('1'), undefined)
  t.is(replica.accepted('1'), undefined)
  assertReplicaInvariants(t, replica)
})

test('EntityReplica: optimistic overlays never mutate synced entities and roll back to latest confirmed row', t => {
  const replica = new EntityReplica()
  const v1: Note = { id: 1, title: 'v1', count: 10, updatedAt: 1 }
  const opt: Note = { id: 1, title: 'draft', count: 10, updatedAt: 1 }
  const v2: Note = { id: 1, title: 'v1', count: 20, updatedAt: 2 }

  replica.writeSynced('1', v1)
  assertReplicaInvariants(t, replica)

  replica.setOverlay('1', { kind: 'upsert', item: opt })
  t.is(replica.getSynced('1'), v1, 'I1: synced is never overwritten by optimistic upsert')
  t.is(replica.getProjected('1'), opt, 'I3: visible reflects optimistic overlay')
  assertReplicaInvariants(t, replica)

  // A newer confirmed server row arrives while the optimistic overlay is still active.
  replica.writeSynced('1', v2)
  t.is(replica.getSynced('1'), v2)
  t.is(replica.getProjected('1'), opt, 'active overlay stays masked until rebased/cleared')
  assertReplicaInvariants(t, replica)

  // Rolling back the optimistic overlay restores v2, never stale v1.
  replica.setOverlay('1', null)
  t.is(replica.getProjected('1'), v2)
  assertReplicaInvariants(t, replica)
})

test('EntityReplica: stale server events compare against synced, never against optimistic overlay', t => {
  const replica = new EntityReplica()
  const v2: Note = { id: 1, title: 'v2', count: 2, updatedAt: 2 }
  const opt: Note = { id: 1, title: 'opt', count: 2, updatedAt: 0 }
  const staleV1: Note = { id: 1, title: 'v1', count: 1, updatedAt: 1 }

  replica.writeSynced('1', v2)
  replica.setOverlay('1', { kind: 'upsert', item: opt })

  const processed: ProcessedCacheEvent[] = []
  replica.applyEvents({
    serviceName: 'notes',
    events: [
      { mode: 'server', source: 'realtime', serviceName: 'notes', type: 'patched', item: staleV1 },
    ],
    getId,
    isItemStale,
    processedEvents: processed,
  })

  t.is(
    processed.length,
    0,
    'stale server event rejected against synced updatedAt=2 despite overlay updatedAt=0',
  )
  t.is(replica.getSynced('1'), v2)
  t.is(replica.getProjected('1'), opt)
  assertReplicaInvariants(t, replica)
})

test('EntityReplica: optimistic delete hides row without deleting synced; unreferenced eviction preserves overlay', t => {
  const replica = new EntityReplica()
  const row: Note = { id: 1, title: 'a', count: 1, updatedAt: 1 }
  const created: Note = { id: 2, title: 'opt-create', count: 0, updatedAt: 0 }

  replica.writeSynced('1', row)
  replica.setOverlay('1', { kind: 'delete' })
  t.true(replica.hasSynced('1'))
  t.false(replica.visible.has('1'))
  assertReplicaInvariants(t, replica)

  // Rollback of delete restores confirmed row immediately.
  replica.setOverlay('1', null)
  t.is(replica.getProjected('1'), row)
  assertReplicaInvariants(t, replica)

  // Unreferenced eviction never drops an active optimistic create.
  replica.setOverlay('2', { kind: 'upsert', item: created })
  replica.forget('2')
  t.is(replica.getProjected('2'), created)
  assertReplicaInvariants(t, replica)
})

test('integration: server fetch updating another field during a failing optimistic patch preserves the fresher confirmed row on rollback', async t => {
  const schema = createSchema({ services: { notes: service<{ item: Note }>() } })
  const { q } = createHooks(schema)
  const initial: Note = { id: 1, title: 'v1', count: 10, updatedAt: 1 }
  const feathers = mockFeathers({ notes: { data: { 1: initial } } }, { queryAwareFind: true })
  const notes = feathers.service('notes')
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    eventBatchInterval: 0,
    reconcileCooldown: 0,
    retry: false,
  })
  t.teardown(() => figbird.dispose())

  const detail = figbird.query(q.notes.get(1))
  t.teardown(detail.subscribe(() => {}))
  await waitFor(() => detail.getSnapshot().status === 'success', 'initial get')

  let rejectPatch!: (err: Error) => void
  notes.patch = () =>
    new Promise((_resolve, reject) => {
      rejectPatch = reject
    })

  // Start an optimistic patch on `title`.
  const pending = figbird.m.notes.patch(1, { title: 'draft' }).catch(() => {})
  await flushTasks()
  t.like(detail.getSnapshot().data, { title: 'draft', count: 10 })

  const serviceState = figbird.getState().get('notes')!
  const replica = replicaOf(serviceState)
  t.like(replica.getSynced('1'), { title: 'v1', count: 10 }, 'synced entity stayed clean')
  assertReplicaInvariants(t, replica)

  // Meanwhile, the server updates `count` (no realtime event) and a snapshot read fetches it.
  notes.data[1] = { id: 1, title: 'v1', count: 42, updatedAt: 2 }
  const snap = figbird.query(q.notes.all().snapshot())
  t.teardown(snap.subscribe(() => {}))
  await waitFor(() => snap.getSnapshot().status === 'success', 'snapshot fetch')

  // Synced state accepted count=42, and the active optimistic patch rebased on top of it!
  t.like(replica.getSynced('1'), { title: 'v1', count: 42 })
  t.like(detail.getSnapshot().data, { title: 'draft', count: 42 })
  assertReplicaInvariants(t, replica)

  // Now the optimistic patch fails: rollback lands on count=42, never stale count=10.
  rejectPatch(new Error('rejected'))
  await pending
  await flushTasks()
  t.like(detail.getSnapshot().data, { title: 'v1', count: 42 })
  t.false(replica.hasOverlay('1'))
  assertReplicaInvariants(t, replica)
})

test('EntityReplica: a row cached before an invalidation is unconfirmed until the server sends it again', t => {
  const replica = new EntityReplica()
  const apply = (item: Note): ProcessedCacheEvent[] => {
    const processedEvents: ProcessedCacheEvent[] = []
    replica.applyEvents({
      serviceName: 'notes',
      events: [{ mode: 'server', source: 'realtime', serviceName: 'notes', type: 'patched', item }],
      getId,
      isItemStale,
      processedEvents,
    })
    return processedEvents
  }
  replica.writeSynced('1', { id: 1, title: 'v1', count: 1, updatedAt: 1 })
  t.true(replica.isCurrent('1'))

  const sentAt = replica.stamp()
  replica.invalidate()
  t.false(replica.isCurrent('1'))
  t.false(replica.confirmedSince('1', sentAt))

  // The event that confirms the row says its previous copy could not be relied on.
  t.is(apply({ id: 1, title: 'v2', count: 1, updatedAt: 2 })[0]?.previousSource, 'stale')
  t.true(replica.isCurrent('1'))
  t.true(replica.confirmedSince('1', sentAt))
  t.is(apply({ id: 1, title: 'v3', count: 1, updatedAt: 3 })[0]?.previousSource, 'live')
})

test('a fetched row is confirmed when it lands, and is not current if sent before a gap', t => {
  const replica = new EntityReplica()
  const fetched = (item: { id: number; title: string; count: number }, sentAt: number) =>
    replica.applyEvents({
      serviceName: 'notes',
      events: [
        { mode: 'server', source: 'fetch', serviceName: 'notes', type: 'updated', item, sentAt },
      ],
      getId,
      isItemStale: () => false,
      processedEvents: [],
    })

  // Two requests overlap: the first sent lands first, so the second must see it landed.
  const first = replica.stamp()
  const second = replica.stamp()
  fetched({ id: 1, title: 'newer', count: 1 }, first)
  t.true(replica.confirmedSince('1', second))

  // A response whose request predates a gap confirms the row without making it current.
  const beforeGap = replica.stamp()
  replica.invalidate()
  fetched({ id: 1, title: 'old', count: 1 }, beforeGap)
  t.false(replica.isCurrent('1'))
  fetched({ id: 1, title: 'fresh', count: 1 }, replica.stamp())
  t.true(replica.isCurrent('1'))
  // An older response landing late with the same value does not take that back.
  fetched({ id: 1, title: 'fresh', count: 1 }, beforeGap)
  t.true(replica.isCurrent('1'))

  // A notification can invalidate just one row during another read.
  const inFlight = replica.stamp()
  fetched({ id: 2, title: 'other', count: 1 }, inFlight)
  replica.applyEvents({
    serviceName: 'notes',
    events: [
      {
        mode: 'server',
        source: 'realtime',
        serviceName: 'notes',
        type: 'patched',
        item: { id: 1 },
      },
    ],
    getId,
    isItemStale,
    isInvalidation: () => true,
    processedEvents: [],
  })
  t.false(replica.isCurrent('1'))
  t.true(replica.isCurrent('2'))
  t.false(replica.confirmedSince('1', inFlight))
  fetched({ id: 1, title: 'fresh', count: 1 }, inFlight)
  t.false(replica.isCurrent('1'))
  fetched({ id: 1, title: 'current', count: 1 }, replica.stamp())
  t.true(replica.isCurrent('1'))
})

test('a stale create proves membership without confirming the cached row after a gap', t => {
  const replica = new EntityReplica()
  const fresh = { id: 1, title: 'current', count: 1, updatedAt: 2 }
  replica.writeSynced('1', fresh)
  replica.invalidate()
  const sentAt = replica.stamp()
  const processedEvents: ProcessedCacheEvent[] = []
  replica.applyEvents({
    serviceName: 'notes',
    events: [
      {
        mode: 'server',
        source: 'realtime',
        serviceName: 'notes',
        type: 'created',
        item: { ...fresh, updatedAt: 1 },
      },
    ],
    getId,
    isItemStale,
    processedEvents,
  })
  t.like(processedEvents[0], { membershipOnly: true, item: fresh })
  t.false(replica.isCurrent('1'))
  t.false(replica.confirmedSince('1', sentAt))
})

test('confirmed record, accepted input and pending intent have independent lifetimes', t => {
  const replica = new EntityReplica()
  const row = { id: 1, title: 'old', count: 1, updatedAt: 1 }
  replica.writeSynced('1', row)
  replica.acknowledgeWrite(
    '1',
    { method: 'patch', id: 1, serviceName: 'notes', data: { title: 'accepted' } },
    getId,
  )
  const accepted = { ...row, title: 'accepted' }
  t.deepEqual(replica.getBase('1'), accepted)
  t.is(replica.getSynced('1'), row)
  t.false(replica.isCurrent('1'))
  replica.project(
    '1',
    [
      {
        optimistic: true,
        desc: { method: 'patch', id: 1, serviceName: 'notes', data: { count: 2 } },
      },
    ],
    getId,
  )
  t.deepEqual(replica.getProjected('1'), { ...accepted, count: 2 })
  t.deepEqual(replica.getBase('1'), accepted)
  t.is(replica.getSynced('1'), row)
  t.false(replica.visible.has('1'))
  replica.project('1', [], getId)
  t.deepEqual(replica.getProjected('1'), accepted)
  const server = { ...row, title: 'ACCEPTED', updatedAt: 2 }
  replica.writeSynced('1', server)
  t.is(replica.getProjected('1'), server)
  t.is(replica.visible.get('1'), server)
  t.true(replica.isCurrent('1'))
})
