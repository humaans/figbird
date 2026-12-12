import test from 'ava'
import { createSchema, FeathersAdapter, Figbird, service } from '../lib/index.js'
import { TestClock } from './clock.js'
import { mockFeathers } from './helpers.js'
import { deferred } from './mutation-test-helpers.js'

type Row = { id: number; active: boolean; rank: number; title: string; updatedAt: number }
const schema = createSchema({ services: { items: service<{ item: Row }>() } })
const row = (id: number): Row => ({ id, active: true, rank: id, title: 'old', updatedAt: 1 })
function fixture(t: { teardown(fn: () => void): void }) {
  const f = mockFeathers(
    { items: { data: { 1: row(1), 2: row(2), 3: row(3), 4: row(4) } } },
    { queryAwareFind: true },
  )
  const items = f.service('items')
  const clock = new TestClock()
  const client = new Figbird({ schema, adapter: new FeathersAdapter(f), clock })
  t.teardown(() => client.dispose())
  const q = client.q.items.where({ active: true }).orderBy('rank')
  const page = client.query(q.limit(2))
  return { client, clock, items, page, q }
}

for (const source of ['sibling .all()', 'realtime batch'] as const) {
  test('a second row moves off the page in one ' + source, async t => {
    const { client, clock, items, page } = fixture(t)
    page.subscribe(() => {})
    await clock.advance(0)
    t.deepEqual(
      page.getSnapshot().data?.map(r => r.id),
      [1, 2],
    )
    const first = { ...row(1), title: 'new', updatedAt: 2 }
    const second = { ...row(2), rank: 5, updatedAt: 2 }
    items.data[1] = first
    items.data[2] = second
    if (source === 'sibling .all()') {
      client.query(client.q.items.all()).subscribe(() => {})
    } else {
      items.emit('patched', first)
      items.emit('patched', second)
    }
    await clock.advance(10000)
    t.deepEqual(
      page.getSnapshot().data?.map(r => r.id),
      [1, 3],
    )
  })
}

test('an ID-only removal of a cached match shifts an offset page', async t => {
  const { client, clock, items, q } = fixture(t)
  const page = client.query(q.skip(2).limit(2))
  page.subscribe(() => {})
  await clock.advance(0)
  const detail = client.query(client.q.items.get(1))
  detail.subscribe(() => {})
  await clock.advance(0)
  t.is(detail.getSnapshot().data?.active, true)
  t.deepEqual(
    page.getSnapshot().data?.map(r => r.id),
    [3, 4],
  )
  delete items.data[1]
  items.emit('removed', { id: 1 })
  await clock.advance(10000)
  t.deepEqual(
    { ids: page.getSnapshot().data?.map(r => r.id), total: page.rootMetadata().total },
    { ids: [4], total: 3 },
  )
})

test('an optimistic update of an uncached row changes its rank without increasing total', async t => {
  const { client, clock, page } = fixture(t)
  page.subscribe(() => {})
  await clock.advance(0)
  t.is(page.rootMetadata().total, 4)
  await client.m.items.update(3, { ...row(3), rank: 0, updatedAt: 2 })
  await clock.advance(10000)
  t.deepEqual(
    page.getSnapshot().data?.map(r => r.id),
    [3, 1],
  )
  t.is(page.rootMetadata().total, 4)
})

for (const mode of ['page', 'all'] as const) {
  test('a newer detail overtakes a cold filtered ' + mode, async t => {
    const { client, clock, items, q, page } = fixture(t)
    const gate = deferred<void>()
    const find = items.find.bind(items)
    items.find = async params => {
      const snapshot = await find(params)
      await gate.promise
      return snapshot
    }
    const list = mode === 'page' ? page : client.query(q.all())
    list.subscribe(() => {})
    await clock.advance(0)
    t.is(items.counts.find, 1)
    items.data[1] = { ...row(1), active: false, updatedAt: 2 }
    const detail = client.query(client.q.items.get(1))
    detail.subscribe(() => {})
    await clock.advance(0)
    t.is(detail.getSnapshot().data?.active, false)
    gate.resolve()
    await clock.advance(10000)
    t.deepEqual(
      { ids: list.getSnapshot().data?.map(r => r.id), total: list.rootMetadata().total },
      { ids: mode === 'page' ? [2, 3] : [2, 3, 4], total: 3 },
    )
  })
}

test('a rejected transaction rolls back both related predicates', async t => {
  const doc = { id: 1, authorId: 1, reviewerId: 2 }
  const schema = createSchema({
    services: {
      docs: service<{ item: typeof doc }>(),
      authors: service<{ item: { id: number; active: boolean } }>(),
    },
    relationships: {
      docs: ({ one }) => ({
        author: one({ sourceField: 'authorId', destService: 'authors', destField: 'id' }),
        reviewer: one({ sourceField: 'reviewerId', destService: 'authors', destField: 'id' }),
      }),
    },
  })
  const f = mockFeathers({
    docs: { data: { 1: doc } },
    authors: { data: { 1: { id: 1, active: false }, 2: { id: 2, active: false } } },
  })
  const docs = f.service('docs')
  // Both authors remain inactive on the server throughout the rejected write.
  docs.find = async () => ({ total: 0, limit: 100, skip: 0, data: [] })
  const clock = new TestClock()
  const adapter = new FeathersAdapter(f)
  const gate = deferred<never>()
  adapter.transaction = () => gate.promise
  const client = new Figbird({ schema, adapter, clock })
  t.teardown(() => client.dispose())
  const list = client.query(client.q.docs.where({ 'author.active': true, 'reviewer.active': true }))
  const authors = client.query(client.q.authors)
  authors.subscribe(() => {})
  list.subscribe(() => {})
  await clock.advance(0)
  client.query(client.q.docs.get(1)).subscribe(() => {})
  await clock.advance(0)
  t.deepEqual(list.getSnapshot().data, [])
  const tx = client.transaction(tx => {
    tx.m.authors.patch(1, { active: true })
    tx.m.authors.patch(2, { active: true })
  })
  const rejected = t.throwsAsync(tx, { message: 'rejected' })
  await clock.advance(0)
  t.deepEqual(list.getSnapshot().data, [doc])
  gate.reject(new Error('rejected'))
  await rejected
  await clock.advance(10000)
  t.deepEqual(
    authors.getSnapshot().data?.map(a => a.active),
    [false, false],
  )
  t.deepEqual(
    { ids: list.getSnapshot().data?.map(r => r.id), total: list.rootMetadata().total },
    { ids: [], total: 0 },
  )
})
