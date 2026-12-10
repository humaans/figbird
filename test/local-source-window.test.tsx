// An offset window and rows in its skipped region.
import test from 'ava'
import { EventEmitter } from 'node:events'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib'
import { mockFeathers, waitFor, waitForEmissions, type TestItem } from './helpers'

interface Person extends TestItem {
  id: number
  name: string
  status: string
}
const schema = createSchema({ services: { people: service<{ item: Person }>() } })
const { q } = createHooks(schema)
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

function app(t: { teardown(fn: () => void): void }) {
  const feathers = mockFeathers(
    {
      people: {
        data: {
          1: { id: 1, name: 'a', status: 'active' },
          2: { id: 2, name: 'b', status: 'active' },
          3: { id: 3, name: 'c', status: 'active' },
          4: { id: 4, name: 'd', status: 'active' },
        },
      },
    },
    { queryAwareFind: true },
  )
  const io = new EventEmitter()
  ;(feathers as unknown as { io: EventEmitter }).io = io
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    eventBatchInterval: 0,
    reconcileCooldown: 0,
    reconnectJitter: 0,
    retry: false,
  })
  t.teardown(() => figbird.dispose())
  return { figbird, io, people: feathers.service('people') }
}

for (const between of ['nothing', 'refetch(service)', 'reconnect'] as const) {
  test(`an offset window follows a row leaving its skipped region, the row cached by an earlier event (${between} between)`, async t => {
    const { figbird, io, people } = app(t)
    const ref = figbird.query(q.people.where({ status: 'active' }).orderBy('name').limit(2).skip(1))
    t.teardown(ref.subscribe(() => {}))
    await waitFor(() => ref.getSnapshot().status === 'success', 'the window')
    const names = () => (ref.getSnapshot().data as Person[]).map(person => person.name)
    t.deepEqual(names(), ['b', 'c'])

    // An event for the skipped row caches it.
    await people.patch(1, { name: 'a2' })
    await waitForEmissions()
    await sleep(20)
    t.deepEqual(names(), ['b', 'c'])

    if (between === 'refetch(service)') figbird.refetch('people')
    if (between === 'reconnect') io.emit('reconnect')
    await sleep(30)
    t.deepEqual(names(), ['b', 'c'])

    // It leaves the filter, with an event: the window shifts.
    await people.patch(1, { status: 'archived' })
    await waitForEmissions()
    await sleep(40)
    t.deepEqual(names(), ['c', 'd'])
  })
}

test('an offset window follows a never-cached row leaving its skipped region', async t => {
  const { figbird, people } = app(t)
  const ref = figbird.query(q.people.where({ status: 'active' }).orderBy('name').limit(2).skip(1))
  t.teardown(ref.subscribe(() => {}))
  await waitFor(() => ref.getSnapshot().status === 'success', 'the window')
  const names = () => (ref.getSnapshot().data as Person[]).map(person => person.name)
  await people.patch(1, { status: 'archived' })
  await waitForEmissions()
  await sleep(40)
  t.deepEqual(names(), ['c', 'd'])
})
