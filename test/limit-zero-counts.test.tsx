import test from 'ava'
import { createSchema, service } from '../lib'
import { flushTasks } from './clock.js'
import { createTestApp, type TestItem } from './helpers'

interface Row extends TestItem {
  id: string
  bulkId: string
  sentAt: string | null
}

const schema = createSchema({ services: { rows: service<{ item: Row }>() } })

function fixture(t: { teardown(fn: () => void): void }) {
  const { feathers, figbird } = createTestApp(
    schema,
    {
      rows: {
        data: {
          a: { id: 'a', bulkId: 'b1', sentAt: null },
          b: { id: 'b', bulkId: 'b1', sentAt: null },
          c: { id: 'c', bulkId: 'b2', sentAt: null },
        },
      },
    },
    { queryAwareFind: true },
  )
  t.teardown(() => figbird.dispose())
  const count = figbird.queryDesc({
    serviceName: 'rows',
    method: 'find',
    params: { query: { bulkId: 'b1', $limit: 0 } },
  })
  t.teardown(count.subscribe(() => {}))
  return { figbird, rows: feathers.service('rows'), total: () => count.getSnapshot()?.meta.total }
}

test('a $limit: 0 count drops a row removed in realtime', async t => {
  const { rows, total } = fixture(t)
  await flushTasks()
  t.is(total(), 2)
  await rows.remove('a')
  await flushTasks()
  t.is(total(), 1)
})

test('a soft deletion refreshes a $limit: 0 count without assuming which bulk lost a row', async t => {
  const { rows, total } = fixture(t)
  await flushTasks()
  t.is(total(), 2)
  delete rows.data.a
  rows.emit('removed', { id: 'a', deleted: true })
  await flushTasks()
  t.is(total(), 1)
  t.is(rows.counts.find, 2)

  delete rows.data.c
  rows.emit('removed', { id: 'c', deleted: true })
  await flushTasks()
  t.is(total(), 1)
})

test('an off-page removal can change a filtered total without changing the visible rows', async t => {
  const { figbird, rows, total } = fixture(t)
  const page = figbird.query(figbird.q.rows.where({ bulkId: 'b1' }).orderBy('id').limit(1))
  t.teardown(page.subscribe(() => {}))
  await flushTasks()
  t.is(page.rootMetadata().total, 2)
  delete rows.data.b
  rows.emit('removed', { id: 'b', deletedAt: '2026-12-14' })
  await flushTasks()
  t.deepEqual(page.getSnapshot().data, [rows.data.a])
  t.is(page.rootMetadata().total, 1)
  t.is(total(), 1)
})

test('an ID-only patch can move a row out of and back into a count', async t => {
  const { rows, total } = fixture(t)
  await flushTasks()
  t.is(total(), 2)
  for (const bulkId of ['b2', 'b1']) {
    rows.data.a = { ...rows.data.a, bulkId }
    rows.emit('patched', { id: 'a' })
    await flushTasks()
    t.is(total(), bulkId === 'b1' ? 2 : 1)
  }
})

test('a removal naming the bulk can still omit a field used by a narrower count', async t => {
  const { figbird, rows } = fixture(t)
  rows.data.a = { ...rows.data.a, sentAt: 'today' }
  const sent = figbird.query(figbird.q.rows.where({ bulkId: 'b1', sentAt: 'today' }).limit(0))
  t.teardown(sent.subscribe(() => {}))
  await flushTasks()
  t.is(sent.rootMetadata().total, 1)
  delete rows.data.a
  rows.emit('removed', { id: 'a', bulkId: 'b1', deleted: true })
  await flushTasks()
  t.is(sent.rootMetadata().total, 0)
})

test('a full removal from another bulk leaves the count alone', async t => {
  const { rows, total } = fixture(t)
  await flushTasks()
  await rows.remove('c')
  await flushTasks()
  t.is(total(), 2)
  t.is(rows.counts.find, 1)
})
