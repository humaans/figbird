// A read answered from a list while its own older request is still out: when that
// older response lands it must not replace the newer answer, nor be trusted.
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

function app(
  t: { teardown(fn: () => void): void },
  data: Record<number, Person>,
  reconcileCooldown = 0,
) {
  const feathers = mockFeathers({ people: { data } }, { queryAwareFind: true })
  const io = new EventEmitter()
  ;(feathers as unknown as { io: EventEmitter }).io = io
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    eventBatchInterval: 0,
    reconcileCooldown,
    reconnectJitter: 0,
    retry: false,
  })
  t.teardown(() => figbird.dispose())
  const people = feathers.service('people')
  const find = people.find.bind(people)
  // Responses are computed when asked; held ones are delivered when released.
  const held: Array<() => void> = []
  const gate = { hold: (_query: Record<string, unknown>) => false }
  people.find = async (params: { query?: Record<string, unknown> }) => {
    const result = await find(params as never)
    if (gate.hold(params?.query ?? {})) await new Promise<void>(release => held.push(release))
    return result
  }
  const mount = async (query: unknown) => {
    const ref = figbird.query(query as Parameters<typeof figbird.query>[0])
    t.teardown(ref.subscribe(() => {}))
    await waitFor(() => ref.getSnapshot().status === 'success', 'load')
    return ref
  }
  const releaseAll = () => {
    while (held.length) held.shift()!()
  }
  return { figbird, io, people, gate, held, mount, releaseAll }
}
const ids = (ref: { getSnapshot(): { data?: unknown } }) =>
  ((ref.getSnapshot().data ?? []) as Person[]).map(person => person.id).sort((a, b) => a - b)
const sorted = (query: Record<string, unknown>) => query.$sort !== undefined

for (const trigger of ['reconnect', 'refetch(service)'] as const) {
  test(`a list's refetch sent before a ${trigger} does not replace the answer it got from its twin since`, async t => {
    const { figbird, io, people, gate, mount, releaseAll } = app(t, {
      1: { id: 1, name: 'a', status: 'active' },
      5: { id: 5, name: 'e', status: 'active' },
    })
    // The sorted list first, so it is asked first and the plain one waits for it.
    const byName = await mount(q.people.where({ status: 'active' }).orderBy('name').all())
    const plain = await mount(q.people.where({ status: 'active' }).all())
    await sleep(10)

    // The plain list's own refetch is computed now and arrives late.
    gate.hold = query => !sorted(query)
    plain.refetch()
    await sleep(5)
    gate.hold = () => false
    // Then the row is removed with no event, and everything is asked again.
    delete people.data[5]
    if (trigger === 'reconnect') io.emit('reconnect')
    else figbird.refetch('people')
    await sleep(30)
    t.deepEqual(ids(byName), [1])
    releaseAll()
    await sleep(60)
    t.false(plain.getSnapshot().isFetching)
    t.deepEqual(ids(byName), [1], 'the sorted list')
    t.deepEqual(ids(plain), [1], 'the plain list follows the server')
  })
}

test('twin lists keep a row an id-only event announced while one of them was refetching', async t => {
  // With a cooldown, the event's reconcile of the refetching list is deferred, so its
  // twin asks the server and the refetching list is then answered from the twin.
  const { io, people, gate, mount, releaseAll } = app(
    t,
    { 1: { id: 1, name: 'a', status: 'active' }, 10: { id: 10, name: 'j', status: 'invited' } },
    30,
  )
  const plain = await mount(q.people.where({ status: 'active' }).all())
  const byName = await mount(q.people.where({ status: 'active' }).orderBy('name').all())
  await sleep(50)

  // The plain list's reconnect refetch is computed now and arrives late.
  gate.hold = query => !sorted(query)
  io.emit('reconnect')
  await sleep(5)
  gate.hold = () => false
  // The row joins the filter; the server announces it with an id-only event.
  people.data[10] = { id: 10, name: 'j', status: 'active' }
  people.emit('patched', { id: 10 })
  await waitForEmissions()
  await sleep(60)
  releaseAll()
  await sleep(120)
  t.false(plain.getSnapshot().isFetching || byName.getSnapshot().isFetching)
  t.deepEqual(ids(plain), [1, 10], 'the plain list')
  t.deepEqual(ids(byName), [1, 10], 'the sorted list')
})

test("a list's first load sent before refetch(service) does not overwrite its twin's newer rows", async t => {
  const { figbird, people, gate, mount, releaseAll } = app(t, {
    1: { id: 1, name: 'a', status: 'active' },
    5: { id: 5, name: 'e', status: 'active' },
  })
  // The plain list's first load is computed now and arrives late.
  gate.hold = query => !sorted(query)
  const plain = figbird.query(q.people.where({ status: 'active' }).all() as never)
  t.teardown(plain.subscribe(() => {}))
  await sleep(5)
  gate.hold = () => false
  delete people.data[5]
  figbird.refetch('people')
  const byName = await mount(q.people.where({ status: 'active' }).orderBy('name').all())
  await sleep(20)
  t.deepEqual(ids(byName), [1], 'twin loaded fresh')
  const seen: number[][] = []
  t.teardown(byName.subscribe(() => seen.push(ids(byName))))
  // Hold the plain list's follow-up so the window is observable.
  gate.hold = query => !sorted(query)
  releaseAll()
  await sleep(30)
  t.true(
    seen.every(shown => shown.length === 1 && shown[0] === 1),
    'the twin never shows the older response',
  )
  t.deepEqual(ids(byName), [1], 'the twin keeps its newer rows')
  gate.hold = () => false
  releaseAll()
  await sleep(60)
  t.deepEqual(ids(byName), [1])
  t.deepEqual(ids(plain), [1], 'the plain list follows the server')
})
