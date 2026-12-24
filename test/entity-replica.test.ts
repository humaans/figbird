import test from 'ava'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib/index.js'
import { EntityReplica, replicaOf } from '../lib/core/entityReplica.js'
import { entityKey, type MutationDescriptor, type QueuedEvent } from '../lib/core/queryTypes.js'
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

interface Row {
  id: number
  [field: string]: unknown
}

/** Tell the replica what one server row or notification says. */
function learn(replica: EntityReplica, item: Row, event: Partial<QueuedEvent> = {}) {
  return replica.applyEvent(
    {
      mode: 'server',
      source: 'realtime',
      serviceName: 'notes',
      type: 'updated',
      item,
      ...event,
    } as QueuedEvent,
    entityKey(item.id),
    isItemStale,
  )
}

/** Show these pending edits of one record. None clears them. */
function edit(replica: EntityReplica, id: number, ...descs: PendingEdit[]) {
  replica.project(
    entityKey(id),
    descs.map(desc => ({
      optimistic: true,
      desc: { serviceName: 'notes', ...desc } as MutationDescriptor,
    })),
    getId,
  )
}
type PendingEdit =
  | { method: 'patch'; id: number; data: object }
  | { method: 'create'; data: object }
  | { method: 'remove'; id: number }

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
  learn(replica, complete)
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
  const v2: Note = { id: 1, title: 'v1', count: 20, updatedAt: 2 }

  learn(replica, v1)
  assertReplicaInvariants(t, replica)

  const pending: PendingEdit = { method: 'patch', id: 1, data: { title: 'draft' } }
  edit(replica, 1, pending)
  t.is(replica.getSynced('1'), v1, 'an edit never changes the confirmed row')
  t.deepEqual(replica.getProjected('1'), { ...v1, title: 'draft' })
  assertReplicaInvariants(t, replica)

  // A newer confirmed server row arrives while the optimistic overlay is still active.
  learn(replica, v2)
  t.is(replica.getSynced('1'), v2)
  edit(replica, 1, pending)
  t.deepEqual(replica.getProjected('1'), { ...v2, title: 'draft' })
  assertReplicaInvariants(t, replica)

  // Rolling back the optimistic overlay restores v2, never stale v1.
  edit(replica, 1)
  t.is(replica.getProjected('1'), v2)
  assertReplicaInvariants(t, replica)
})

test('EntityReplica: stale server events compare against synced, never against optimistic overlay', t => {
  const replica = new EntityReplica()
  const v2: Note = { id: 1, title: 'v2', count: 2, updatedAt: 2 }
  const staleV1: Note = { id: 1, title: 'v1', count: 1, updatedAt: 1 }

  learn(replica, v2)
  edit(replica, 1, { method: 'patch', id: 1, data: { title: 'opt', updatedAt: 0 } })

  t.is(learn(replica, staleV1, { type: 'patched' }), null)
  t.is(replica.getSynced('1'), v2)
  t.like(replica.getProjected('1'), { title: 'opt', updatedAt: 0 })
  assertReplicaInvariants(t, replica)
})

test('EntityReplica: optimistic delete hides row without deleting synced; unreferenced eviction preserves overlay', t => {
  const replica = new EntityReplica()
  const row: Note = { id: 1, title: 'a', count: 1, updatedAt: 1 }
  const created: Note = { id: 2, title: 'opt-create', count: 0, updatedAt: 0 }

  learn(replica, row)
  edit(replica, 1, { method: 'remove', id: 1 })
  t.true(replica.hasSynced('1'))
  t.false(replica.visible.has('1'))
  assertReplicaInvariants(t, replica)

  // Rollback of delete restores confirmed row immediately.
  edit(replica, 1)
  t.is(replica.getProjected('1'), row)
  assertReplicaInvariants(t, replica)

  // Unreferenced eviction never drops an active optimistic create.
  edit(replica, 2, { method: 'create', data: created })
  replica.forget('2')
  t.deepEqual(replica.getProjected('2'), created)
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
  learn(replica, { id: 1, title: 'v1', count: 1, updatedAt: 1 })
  t.true(replica.isCurrent('1'))

  const sentAt = replica.stamp()
  replica.invalidate()
  t.false(replica.isCurrent('1'))
  t.false(replica.confirmedSince('1', sentAt))

  // The event that confirms the row says its previous copy could not be relied on.
  t.like(learn(replica, { id: 1, title: 'v2', count: 1, updatedAt: 2 }), {
    previousSource: 'stale',
  })
  t.true(replica.isCurrent('1'))
  t.true(replica.confirmedSince('1', sentAt))
  t.like(learn(replica, { id: 1, title: 'v3', count: 1, updatedAt: 3 }), { previousSource: 'live' })
})

test('a fetched row is confirmed when it lands, and is not current if sent before a gap', t => {
  const replica = new EntityReplica()
  const fetched = (item: { id: number; title: string; count: number }, sentAt: number) =>
    learn(replica, item, { source: 'fetch', sentAt })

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
  replica.invalidateRow('1')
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
  learn(replica, fresh)
  replica.invalidate()
  const sentAt = replica.stamp()
  t.like(learn(replica, { ...fresh, updatedAt: 1 }, { type: 'created' }), { item: fresh })
  t.false(replica.isCurrent('1'))
  t.false(replica.confirmedSince('1', sentAt))
})

test('confirmed record, accepted input and pending intent have independent lifetimes', t => {
  const replica = new EntityReplica()
  const row = { id: 1, title: 'old', count: 1, updatedAt: 1 }
  learn(replica, row)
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
  learn(replica, server)
  t.is(replica.getProjected('1'), server)
  t.is(replica.visible.get('1'), server)
  t.true(replica.isCurrent('1'))
})
