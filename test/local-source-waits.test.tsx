// Reads that wait for a refetching list.
import test from 'ava'
import { EventEmitter } from 'node:events'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib'
import { mockFeathers, waitFor, type TestItem } from './helpers'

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

function app(t: { teardown(fn: () => void): void }, opts: Record<string, unknown> = {}) {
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
    ...opts,
  })
  t.teardown(() => figbird.dispose())
  return { figbird, io, people: feathers.service('people') }
}

test('a get a filtered list holds is not held back by the list retrying after a reconnect', async t => {
  const { figbird, io, people } = app(t, { retry: 3, retryDelay: 150 })
  const list = await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  const detail = await load(t, figbird.query(q.people.get(3)))
  await sleep(10)

  // Missed while disconnected; the list's request keeps failing, a get would succeed.
  people.data[3] = { ...alan, name: 'Alan T.' }
  people.find = async () => {
    throw new Error('timeout')
  }
  io.emit('reconnect')
  await sleep(100)
  t.true(list.getSnapshot().isFetching, 'the list is still retrying')
  t.log('get while the list retries:', JSON.stringify(detail.getSnapshot()))
  t.is((detail.getSnapshot().data as Person).name, 'Alan T.', 'the get asked the server')
})

test('root-only: subscribing again to a read that waits for the root makes no request', async t => {
  const { figbird, io, people } = app(t)
  const find = people.find.bind(people)
  let slow = 0
  people.find = async (params: never) => {
    const result = await find(params)
    if (slow) await sleep(slow)
    return result
  }
  await load(t, figbird.query(q.people.all()))
  const active = await load(t, figbird.query(q.people.where({ status: 'active' }).orderBy('id')))
  const detail = await load(t, figbird.query(q.people.get(3)))
  const counts = { find: people.counts.find, get: people.counts.get }

  slow = 40
  io.emit('reconnect')
  await sleep(5)
  // Another component mounts the same reads while they wait for the root.
  t.teardown(active.subscribe(() => {}))
  t.teardown(detail.subscribe(() => {}))
  await sleep(120)
  t.deepEqual(
    { find: people.counts.find - counts.find, get: people.counts.get - counts.get },
    { find: 1, get: 0 },
    'only the root asked the server',
  )
})
