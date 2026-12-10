// An id-only realtime event ("row 3 changed, ask again") must reach the server.
import test from 'ava'
import { EventEmitter } from 'node:events'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib'
import { mockFeathers, waitFor, waitForEmissions, type TestItem } from './helpers'

interface Person extends TestItem {
  id: number
  name: string
  status: string
  teamId?: number
}
const schema = createSchema({ services: { people: service<{ item: Person }>() } })
const { q } = createHooks(schema)

const ada: Person = { id: 1, name: 'Ada', status: 'active', teamId: 1 }
const grace: Person = { id: 2, name: 'Grace', status: 'archived', teamId: 1 }
const alan: Person = { id: 3, name: 'Alan', status: 'active', teamId: 2 }

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

interface Readable {
  subscribe(fn: () => void): () => void
  getSnapshot(): { status: string; data?: unknown; isFetching: boolean; error?: unknown }
}
async function load<R extends Readable>(t: { teardown(fn: () => void): void }, ref: R): Promise<R> {
  t.teardown(ref.subscribe(() => {}))
  await waitFor(() => ref.getSnapshot().status !== 'loading', 'the query to load')
  return ref
}
const rows = (ref: Readable) => (ref.getSnapshot().data ?? []) as Person[]
const names = (ref: Readable) =>
  rows(ref)
    .map(person => person.name)
    .sort()

function app(t: { teardown(fn: () => void): void }) {
  const feathers = mockFeathers(
    { people: { data: { 1: ada, 2: grace, 3: alan } } },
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

test('two unfiltered .all() lists in different orders follow an id-only event', async t => {
  const { figbird, people } = app(t)
  const plain = await load(t, figbird.query(q.people.all()))
  const byName = await load(t, figbird.query(q.people.orderBy('name').all()))
  const finds = people.counts.find

  people.data[3] = { ...alan, name: 'Alan T.' }
  people.emit('patched', { id: 3 })
  await waitForEmissions()
  await sleep(60)
  t.true(people.counts.find > finds, 'a list asked the server')
  t.deepEqual(names(plain), ['Ada', 'Alan T.', 'Grace'])
  t.deepEqual(names(byName), ['Ada', 'Alan T.', 'Grace'])
})

test('two filtered .all() lists with the same filter follow an id-only event', async t => {
  const { figbird, people } = app(t)
  const plain = await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  const byName = await load(
    t,
    figbird.query(q.people.where({ status: 'active' }).orderBy('name').all()),
  )
  const detail = await load(t, figbird.query(q.people.get(3)))
  const finds = people.counts.find

  people.data[3] = { ...alan, name: 'Alan T.' }
  people.emit('patched', { id: 3 })
  await waitForEmissions()
  await sleep(60)
  t.true(people.counts.find > finds, 'a list asked the server')
  t.deepEqual(names(plain), ['Ada', 'Alan T.'])
  t.deepEqual(names(byName), ['Ada', 'Alan T.'])
  t.is((detail.getSnapshot().data as Person).name, 'Alan T.')
})

test('a get mounted before the list that holds its row follows an id-only event when the list fails', async t => {
  const { figbird, people } = app(t)
  const detail = await load(t, figbird.query(q.people.get(3)))
  const list = await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  await sleep(10)

  const find = people.find.bind(people)
  people.find = async () => {
    throw new Error('offline')
  }
  people.data[3] = { ...alan, name: 'Alan T.' }
  people.emit('patched', { id: 3 })
  await waitForEmissions()
  await sleep(60)
  people.find = find
  t.truthy(list.getSnapshot().error, 'the list failed')
  t.is((detail.getSnapshot().data as Person).name, 'Alan T.', 'the get asked the server')
})
