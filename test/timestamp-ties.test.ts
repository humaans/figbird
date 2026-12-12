import test from 'ava'
import { EventEmitter } from 'node:events'
import { createSchema, service, FeathersAdapter, Figbird } from '../lib/index.js'
import { TestClock } from './clock.js'

const schema = createSchema({
  services: { items: service<{ item: { id: number; title: string; updatedAt: number } }>() },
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
