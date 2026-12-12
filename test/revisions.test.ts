import { EventEmitter } from 'node:events'
import test from 'ava'
import { createSchema, service, FeathersAdapter, Figbird } from '../lib/index.js'
import { TestClock } from './clock.js'
import { deferred } from './mutation-test-helpers.js'

type Row = { id: number; title: string }
const schema = createSchema({ services: { items: service<{ item: Row }>() } })
const row = (title: string) => ({ id: 1, title })
function stamp(revision: string, result: unknown) {
  return { __figbird: { revision }, result }
}
function setup() {
  const clock = new TestClock()
  const calls: unknown[] = []
  const db = { value: row('first'), revision: '1', fallback: false }
  const reply = (raw: unknown) => (db.fallback ? raw : stamp(db.revision, raw))
  const items = Object.assign(new EventEmitter(), {
    async find(params?: unknown): Promise<unknown> {
      calls.push(params)
      return reply([db.value])
    },
    async get(): Promise<unknown> {
      return reply(db.value)
    },
    async patch(_id: number, _data: unknown, params?: unknown): Promise<unknown> {
      calls.push(params)
      return reply(db.value)
    },
  })
  const adapter = new FeathersAdapter(
    { service: () => items },
    { revisions: name => name === 'items' },
  )
  const client = new Figbird({
    schema,
    adapter,
    clock,
    reconcileCooldown: 0,
    retry: 1,
    retryDelay: 0,
  })
  const list = client.query(client.q.items.limit(4))
  list.subscribe(() => {})
  const settle = () => clock.advance(1000)
  return { db, items, adapter, client, calls, settle, list }
}

test('each window must prove coverage independently of a newer detail read', async t => {
  const { db, items, client, calls, settle, list } = setup()
  await settle()
  t.is(calls.length, 1)
  t.like(calls[0], { query: { __meta: { figbirdRevisions: 1 } } })
  db.revision = '9007199254740993'
  db.value = row('current')
  const detail = client.query(client.q.items.get(1))
  detail.subscribe(() => {})
  await settle()
  detail.refetch()
  await settle()
  const before = calls.length
  items.emit('patched', row('late'), 501, '9007199254740992')
  await settle()
  t.is(calls.length, before + 1)
  t.is(list.getSnapshot().data?.[0]?.title, 'current')
  const now = calls.length
  items.emit('removed', row('obsolete'), 502, db.revision)
  items.emit('created', row('obsolete'), 503, '2')
  await settle()
  t.is(calls.length, now)
  t.is(detail.getSnapshot().data?.title, 'current')
  t.is(list.getSnapshot().data?.[0]?.title, 'current')
  client.dispose()
})

test('legacy answers and notifications reconcile without trusting their payload', async t => {
  const { db, items, client, calls, settle, list } = setup()
  db.fallback = true
  await settle()
  db.value = row('actual')
  items.emit('patched', row('late'), 1000)
  await settle()
  t.is(list.getSnapshot().data?.[0]?.title, 'actual')
  items.emit('removed', row('late'), 1001, '0')
  await settle()
  t.is(calls.length, 3)
  t.is(list.getSnapshot().data?.[0]?.title, 'actual')
  client.dispose()
})

test('a reply overtaken by a notification never renders, even for a moment', async t => {
  const { db, items, client, settle, list } = setup()
  await settle()
  const old = deferred<unknown>()
  const find = items.find
  let first = true
  items.find = async params => {
    if (first) {
      first = false
      return old.promise
    }
    return find(params)
  }
  const visible: string[] = []
  list.subscribe(() => {
    visible.push(list.getSnapshot().data?.[0]?.title ?? '')
  })
  list.refetch()
  await settle()
  db.value = row('final')
  db.revision = '3'
  items.emit('patched', row('event'), 1, db.revision)
  old.resolve(stamp('2', [row('obsolete')]))
  await settle()
  t.false(visible.includes('obsolete'))
  t.false(visible.includes('event'))
  t.is(list.getSnapshot().data?.[0]?.title, 'final')
  client.dispose()
})

test('a successful late acknowledgement resolves its caller without reverting a later read', async t => {
  const { db, items, client, settle, list } = setup()
  await settle()
  const ack = deferred<unknown>()
  items.patch = () => ack.promise
  const write = client.m.items.patch(1, { title: 'pending' })
  await settle()
  t.is(list.getSnapshot().data?.[0]?.title, 'pending')
  db.revision = '3'
  db.value = row('final')
  list.refetch()
  await settle()
  ack.resolve(stamp('2', row('obsolete')))
  t.deepEqual(await write, row('obsolete'))
  await settle()
  t.is(list.getSnapshot().data?.[0]?.title, 'final')
  client.dispose()
})

test('a genuine write requests a stamp and unwraps the result without mutating params', async t => {
  const { adapter, calls, settle, client } = setup()
  await settle()
  const params = { query: { __meta: { buildTime: 123 } } }
  t.deepEqual(await adapter.mutate('items', 'patch', [1, {}, params]), row('first'))
  t.deepEqual(calls.at(-1), { query: { __meta: { buildTime: 123, figbirdRevisions: 1 } } })
  t.deepEqual(params, { query: { __meta: { buildTime: 123 } } })
  client.dispose()
})

test('retry a torn read once and surface a persistent failure', async t => {
  const { items, list, settle, client } = setup()
  await settle()
  let calls = 0
  items.find = async () => {
    calls++
    return { __figbird: { unstable: true }, result: [row('torn')] }
  }
  list.refetch()
  await settle()
  t.is(calls, 2)
  t.is(list.getSnapshot().data?.[0]?.title, 'first')
  t.regex(list.getSnapshot().error?.message ?? '', /changed during/)
  client.dispose()
})

test('an offset walk cannot claim the last page revision for the entire result', async t => {
  const { items, client, adapter, settle } = setup()
  await settle()
  let n = 0
  items.find = async () =>
    stamp(String(++n), { data: [{ id: n }], limit: 1, total: 2, skip: n - 1 })
  await t.throwsAsync(adapter.findAll('items'), { message: /changed during/ })
  client.dispose()
})

test('a newer revision can replace a reused ID even when its row timestamp went backwards', async t => {
  const { items, settle, client, list } = setup()
  await settle()
  items.find = async () => stamp('2', [{ id: 1, title: 'old', updatedAt: 300 }])
  list.refetch()
  await settle()
  items.find = async () => stamp('3', [{ id: 1, title: 'replacement', updatedAt: 100 }])
  items.emit('created', { id: 1 }, 4, '3')
  await settle()
  t.is(list.getSnapshot().data?.[0]?.title, 'replacement')
  client.dispose()
})

test('an uncovered removal rechecks a get and clears unavailable data', async t => {
  const { items, settle, client } = setup()
  const detail = client.query(client.q.items.get(1))
  detail.subscribe(() => {})
  await settle()
  items.get = async () => {
    throw Object.assign(new Error('gone'), { code: 404 })
  }
  items.find = async () => stamp('2', [])
  items.emit('removed', { id: 1 }, 3, '2')
  await settle()
  t.falsy(detail.getSnapshot().data)
  t.is(detail.getSnapshot().error?.message, 'gone')
  t.is(detail.getSnapshot(), detail.getSnapshot())
  client.dispose()
})

test('an unstamped delete reply without a body still rechecks the affected list', async t => {
  const { items, settle, client, list } = setup()
  await settle()
  Object.assign(items, { remove: async () => null })
  items.find = async () => []
  await client.m.items.confirmed.remove(1)
  await settle()
  t.deepEqual(list.getSnapshot().data, [])
  client.dispose()
})

test('only certified consecutive full patches reuse ordinary window maintenance', async t => {
  const { items, settle, client, list, db, calls } = setup()
  await settle()
  db.value = row('third')
  db.revision = '3'
  items.emit('patched', row('second'), 4, '2', 'row')
  items.emit('patched', row('third'), 5, '3', 'row')
  await settle()
  t.is(list.getSnapshot().data?.[0]?.title, 'third')
  t.is(calls.length, 1)
  db.revision = '5'
  db.value = row('fifth')
  items.emit('patched', row('gap'), 6, '5', 'row')
  await settle()
  t.is(calls.length, 2)
  t.is(list.getSnapshot().data?.[0]?.title, 'fifth')
  items.emit('patched', row('late'), 7, '4', 'row')
  await settle()
  t.is(calls.length, 2)
  t.is(list.getSnapshot().data?.[0]?.title, 'fifth')
  db.revision = '6'
  db.value = row('sixth')
  items.emit('patched', { id: 1 }, 8, '6', 'row')
  await settle()
  t.is(calls.length, 3)
  t.is(list.getSnapshot().data?.[0]?.title, 'sixth')
  client.dispose()
})

test('a later answer fences off patches waiting in the event batch', async t => {
  const { items, settle, client, list, db } = setup()
  await settle()
  const seen: string[] = []
  list.subscribe(() => seen.push(list.getSnapshot().data?.[0]?.title ?? ''))
  db.value = row('current')
  db.revision = '3'
  const reply = deferred<unknown>()
  const find = items.find
  items.find = () => reply.promise
  list.refetch()
  await settle()
  items.emit('patched', row('behind'), 2, '2', 'row')
  items.find = find
  reply.resolve(stamp('3', [row('current')]))
  await settle()
  t.false(seen.includes('behind'))
  t.is(list.getSnapshot().data?.[0]?.title, 'current')
  client.dispose()
})

test('batched gets carry the supplying read revision, with a real stamped get for a missing id', async t => {
  const calls: string[] = []
  const service = Object.assign(new EventEmitter(), {
    async find() {
      calls.push('find')
      return stamp('7', { data: [row('batched')], limit: 2, skip: 0, total: 1 })
    },
    async get(id: number, params: unknown) {
      calls.push('get')
      t.like(params, { query: { __meta: { figbirdRevisions: 1 } } })
      return stamp('8', { id, title: 'single' })
    },
  })
  const adapter = new FeathersAdapter(
    { service: () => service },
    { revisions: true, batchGets: true },
  )
  const result = await Promise.all([adapter.get('items', 1), adapter.get('items', 2)])
  t.deepEqual(result, [
    { data: row('batched'), revision: '7' },
    { data: { id: 2, title: 'single' }, revision: '8' },
  ])
  t.deepEqual(calls, ['find', 'get'])
})
