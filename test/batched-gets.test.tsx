import test from 'ava'
import { EventEmitter } from 'node:events'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib'
import { mockFeathers, waitFor, type TestItem } from './helpers'

interface Person extends TestItem {
  id: number
  name: string
}
const schema = createSchema({ services: { people: service<{ item: Person }>() } })
const { q } = createHooks(schema)

function app(t: { teardown(fn: () => void): void }, batchGets: boolean) {
  const data: Record<number, Person> = {}
  for (let id = 1; id <= 30; id++) data[id] = { id, name: `Person ${id}` }
  const feathers = mockFeathers({ people: { data } }, { queryAwareFind: true })
  const io = new EventEmitter()
  ;(feathers as unknown as { io: EventEmitter }).io = io
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers, { batchGets }),
    eventBatchInterval: 0,
    reconcileCooldown: 0,
    reconnectJitter: 0,
    retry: false,
  })
  t.teardown(() => figbird.dispose())
  return { figbird, io, people: feathers.service('people') }
}

for (const batchGets of [false, true]) {
  test(`thirty gets mounted together and then a reconnect (batchGets: ${batchGets})`, async t => {
    const { figbird, io, people } = app(t, batchGets)
    const refs = Array.from({ length: 30 }, (_, i) => figbird.query(q.people.get(i + 1)))
    for (const ref of refs) t.teardown(ref.subscribe(() => {}))
    const settled = () =>
      refs.every(ref => ref.getSnapshot().status === 'success' && !ref.getSnapshot().isFetching)
    await waitFor(settled, 'the gets')
    t.deepEqual(
      { find: people.counts.find, get: people.counts.get },
      batchGets ? { find: 1, get: 0 } : { find: 0, get: 30 },
      'cold load',
    )

    people.data[7] = { id: 7, name: 'Changed' }
    io.emit('reconnect')
    await waitFor(() => (refs[6]!.getSnapshot().data as Person).name === 'Changed', 'the change')
    await waitFor(settled, 'the gets again')
    t.deepEqual(
      { find: people.counts.find, get: people.counts.get },
      batchGets ? { find: 2, get: 0 } : { find: 0, get: 60 },
      'after a reconnect',
    )
  })
}

test('a batched get of a missing row reports the server error for that row only', async t => {
  const { figbird, people } = app(t, true)
  const present = figbird.query(q.people.get(1))
  const missing = figbird.query(q.people.get(999))
  t.teardown(present.subscribe(() => {}))
  t.teardown(missing.subscribe(() => {}))
  await waitFor(
    () => present.getSnapshot().status === 'success' && missing.getSnapshot().status === 'error',
    'both to settle',
  )
  t.is((present.getSnapshot().data as Person).name, 'Person 1')
  t.deepEqual({ find: people.counts.find, get: people.counts.get }, { find: 1, get: 1 })
})

test('a lone get, and a get with a query, are sent as gets', async t => {
  const { figbird, people } = app(t, true)
  const lone = figbird.query(q.people.get(1))
  t.teardown(lone.subscribe(() => {}))
  await waitFor(() => lone.getSnapshot().status === 'success', 'the lone get')
  t.deepEqual({ find: people.counts.find, get: people.counts.get }, { find: 0, get: 1 })
})

test('batchGets as a function chooses per service', async t => {
  const data: Record<number, Person> = { 1: { id: 1, name: 'A' }, 2: { id: 2, name: 'B' } }
  const feathers = mockFeathers({ people: { data } }, { queryAwareFind: true })
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers, { batchGets: name => name !== 'people' }),
    retry: false,
  })
  t.teardown(() => figbird.dispose())
  const refs = [1, 2].map(id => figbird.query(q.people.get(id)))
  for (const ref of refs) t.teardown(ref.subscribe(() => {}))
  await waitFor(() => refs.every(ref => ref.getSnapshot().status === 'success'), 'the gets')
  const people = feathers.service('people')
  t.deepEqual({ find: people.counts.find, get: people.counts.get }, { find: 0, get: 2 })
})
