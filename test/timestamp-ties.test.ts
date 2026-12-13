import test from 'ava'
import { EventEmitter } from 'node:events'
import { createSchema, service, FeathersAdapter, Figbird } from '../lib/index.js'
import { TestClock } from './clock.js'
import { mockFeathers } from './helpers.js'
import { deferred } from './mutation-test-helpers.js'

const schema = createSchema({
  services: { items: service<{ item: { id: number; title: string; updatedAt: number } }>() },
})

test('a numeric row version can order writes even when their timestamps go backwards', async t => {
  const clock = new TestClock()
  const first = { id: 1, title: 'first', updatedAt: 20, rowVersion: 1 }
  const last = { ...first, title: 'last', updatedAt: 10, rowVersion: 2 }
  const items = Object.assign(new EventEmitter(), {
    async find() {
      return [first]
    },
  })
  const client = new Figbird({
    schema,
    clock,
    adapter: new FeathersAdapter({ service: () => items }, { updatedAtField: 'rowVersion' }),
  })
  t.teardown(() => client.dispose())
  const page = client.query(client.q.items.limit(2))
  t.teardown(page.subscribe(() => {}))
  await clock.advance(300)
  items.emit('patched', last)
  await clock.advance(300)
  t.is(page.getSnapshot().data?.[0]?.title, 'last')
  items.emit('patched', first)
  await clock.advance(300)
  t.is(page.getSnapshot().data?.[0]?.title, 'last')
})

for (const batched of [true, false]) {
  test(`a conflicting realtime patch at the same timestamp asks the server (batched: ${batched})`, async t => {
    const clock = new TestClock()
    let calls = 0
    const row = (title: string, updatedAt = 2) => ({ id: 1, title, updatedAt })
    const items = Object.assign(new EventEmitter(), {
      async find() {
        calls++
        return [row(calls === 1 ? 'first' : 'latest', calls === 1 ? 1 : 2)]
      },
    })
    const client = new Figbird({
      schema,
      clock,
      adapter: new FeathersAdapter({ service: () => items }),
    })
    t.teardown(() => client.dispose())
    const page = client.query(client.q.items.limit(2))
    const seen: string[] = []
    t.teardown(page.subscribe(() => seen.push(page.getSnapshot().data?.[0]?.title ?? '')))
    await clock.advance(300)
    items.emit('patched', row('latest'))
    if (!batched) await clock.advance(300)
    items.emit('patched', row('late'))
    await clock.advance(3000)
    t.false(seen.includes('late'))
    t.is(page.getSnapshot().data?.[0]?.title, 'latest')
    t.is(calls, 2)
    items.emit('patched', row('latest'))
    await clock.advance(3000)
    t.is(calls, 2)
  })
}

for (const optimistic of [true, false]) {
  for (const latest of ['peer', 'mine', 'echo'] as const) {
    test(`a patch reply racing a same-time event checks the winner (latest: ${latest}, optimistic: ${optimistic})`, async t => {
      const clock = new TestClock()
      const first = { id: 1, title: 'first', updatedAt: 1 }
      const mine = { ...first, title: 'mine', updatedAt: 2 }
      const peer = { ...mine, title: 'peer' }
      const reply = deferred<typeof mine>()
      const feathers = mockFeathers({ items: { data: { 1: first } } })
      const items = feathers.service('items')
      items.patch = () => reply.promise
      const client = new Figbird({ schema, clock, adapter: new FeathersAdapter(feathers) })
      t.teardown(() => client.dispose())
      const list = client.query(client.q.items.orderBy('id').limit(5))
      const detail = client.query(client.q.items.get(1))
      t.teardown(list.subscribe(() => {}))
      t.teardown(detail.subscribe(() => {}))
      await clock.advance(300)
      const reads = () => items.counts.find + items.counts.get
      const before = reads()

      const writer = optimistic ? client.m.items : client.m.items.confirmed
      const result = writer.patch(1, { title: 'mine' })
      await clock.advance(0)
      // Both commit orders can deliver the peer's event before our response.
      items.data[1] = latest === 'echo' ? { ...mine } : peer
      items.emit('patched', items.data[1])
      await clock.advance(300)
      const current = latest === 'peer' ? peer : mine
      items.data[1] = current
      reply.resolve(mine)
      await clock.advance(3000)

      t.deepEqual(await result, mine)
      t.deepEqual(list.getSnapshot().data, [current])
      t.deepEqual(detail.getSnapshot().data, current)
      if (latest === 'echo') t.is(reads(), before)
    })
  }
}
