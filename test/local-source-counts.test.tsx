import { EventEmitter } from 'node:events'
// Request-count comparisons for apps that only use an unfiltered root.
// Request counts that must match origin/master.
import test from 'ava'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib'
import { mockFeathers, waitFor, waitForEmissions, type TestItem } from './helpers'

interface Person extends TestItem {
  id: number
  name: string
  status: string
  teamId?: number
}
const schema = createSchema({
  services: { people: service<{ item: Person }>() },
})
const { q } = createHooks(schema)

const ada: Person = { id: 1, name: 'Ada', status: 'active', teamId: 1 }
const grace: Person = { id: 2, name: 'Grace', status: 'archived', teamId: 1 }
const alan: Person = { id: 3, name: 'Alan', status: 'active', teamId: 2 }

// The root's own requests: its pages, and the id lookup of rows a page walk skipped.
const notRoot = (line: string) =>
  line !== 'find {}' && line !== 'find {"$skip":0}' && !line.startsWith('find {"id":{"$in"')

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

interface Readable {
  subscribe(fn: () => void): () => void
  getSnapshot(): {
    status: string
    data?: unknown
    isFetching: boolean
    error?: unknown
  }
}
async function load<R extends Readable>(t: { teardown(fn: () => void): void }, ref: R): Promise<R> {
  t.teardown(ref.subscribe(() => {}))
  await waitFor(() => ref.getSnapshot().status !== 'loading', 'the query to load')
  return ref
}
const rows = (ref: Readable) => (ref.getSnapshot().data ?? []) as Person[]
const ids = (ref: Readable) => rows(ref).map(person => person.id)

function app(
  t: { teardown(fn: () => void): void },
  data: Record<number, Person> = { 1: ada, 2: grace, 3: alan },
  opts: Record<string, unknown> = {},
) {
  const feathers = mockFeathers({ people: { data } }, { queryAwareFind: true })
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
  const people = feathers.service('people')
  const find = people.find.bind(people)
  const slow = { ms: 0 }
  const log: string[] = []
  people.find = async (params: { query?: Record<string, unknown> }) => {
    log.push('find ' + JSON.stringify(params?.query ?? {}))
    const result = await find(params as never)
    if (slow.ms) await sleep(slow.ms)
    return result
  }
  const get = people.get.bind(people)
  people.get = async (id: never, params: never) => {
    log.push('get ' + id)
    return get(id, params)
  }
  return { figbird, io, people, slow, log }
}

test('root-only: figbird.refetch(service) called twice in a row asks only for the root', async t => {
  const { figbird, people, slow, log } = app(t)
  const root = await load(t, figbird.query(q.people.all()))
  const active = await load(t, figbird.query(q.people.where({ status: 'active' }).orderBy('id')))
  const detail = await load(t, figbird.query(q.people.get(3)))
  t.deepEqual({ find: people.counts.find, get: people.counts.get }, { find: 1, get: 0 })
  log.length = 0
  slow.ms = 20
  figbird.refetch('people')
  figbird.refetch('people')
  await sleep(120)
  t.false(root.getSnapshot().isFetching || active.getSnapshot().isFetching)
  t.deepEqual(ids(active), [1, 3])
  t.is((detail.getSnapshot().data as Person).id, 3)
  t.deepEqual(log.filter(notRoot), [], 'only the root asked the server')
})

test('root-only: a second reconnect while the root refetches asks only for the root', async t => {
  const { figbird, io, people, slow, log } = app(t)
  await load(t, figbird.query(q.people.all()))
  await load(t, figbird.query(q.people.where({ status: 'active' }).orderBy('id')))
  await load(t, figbird.query(q.people.get(3)))
  t.deepEqual({ find: people.counts.find, get: people.counts.get }, { find: 1, get: 0 })
  log.length = 0
  slow.ms = 20
  io.emit('reconnect')
  await sleep(5)
  io.emit('reconnect')
  await sleep(120)
  t.deepEqual(log.filter(notRoot), [], 'only the root asked the server')
})

test('root-only: reads mounted while the root refetches after a reconnect make no request', async t => {
  const { figbird, io, people, slow, log } = app(t)
  await load(t, figbird.query(q.people.all()))
  t.deepEqual({ find: people.counts.find, get: people.counts.get }, { find: 1, get: 0 })
  log.length = 0
  slow.ms = 30
  io.emit('reconnect')
  await sleep(5)
  const active = figbird.query(q.people.where({ status: 'active' }).orderBy('id'))
  t.teardown(active.subscribe(() => {}))
  const detail = figbird.query(q.people.get(3))
  t.teardown(detail.subscribe(() => {}))
  const loadingAtMount = [active.getSnapshot().status, detail.getSnapshot().status]
  await sleep(120)
  t.deepEqual(ids(active), [1, 3])
  t.deepEqual(log.filter(notRoot), [], 'only the root asked the server')
  t.deepEqual(loadingAtMount, ['success', 'success'], 'reads start from the cached rows')
})

test('root-only: reads mounted while the root refetches for figbird.refetch(service) make no request', async t => {
  const { figbird, people, slow, log } = app(t)
  await load(t, figbird.query(q.people.all()))
  t.deepEqual({ find: people.counts.find, get: people.counts.get }, { find: 1, get: 0 })
  log.length = 0
  slow.ms = 30
  figbird.refetch('people')
  await sleep(5)
  const active = figbird.query(q.people.where({ status: 'active' }).orderBy('id'))
  t.teardown(active.subscribe(() => {}))
  const detail = figbird.query(q.people.get(3))
  t.teardown(detail.subscribe(() => {}))
  await sleep(120)
  t.deepEqual(ids(active), [1, 3])
  t.deepEqual(log.filter(notRoot), [], 'only the root asked the server')
})

test('root-only: a row removed while offline costs only the root refetch', async t => {
  const { figbird, io, people, log } = app(t)
  await load(t, figbird.query(q.people.all()))
  const active = await load(t, figbird.query(q.people.where({ status: 'active' }).orderBy('id')))
  const detail = await load(t, figbird.query(q.people.get(3)))
  log.length = 0
  delete people.data[3]
  io.emit('reconnect')
  await sleep(80)
  t.deepEqual(ids(active), [1])
  t.log('detail', JSON.stringify(detail.getSnapshot()))
  t.deepEqual(log.filter(notRoot), [], 'only the root asked the server')
})

test('root-only: an id-only event costs only the root refetch', async t => {
  for (const order of ['root first', 'reads first'] as const) {
    const { figbird, people, log } = app(t)
    const mountRoot = () => load(t, figbird.query(q.people.all()))
    if (order === 'root first') await mountRoot()
    const active = await load(t, figbird.query(q.people.where({ status: 'active' }).orderBy('id')))
    const detail = await load(t, figbird.query(q.people.get(3)))
    if (order === 'reads first') await mountRoot()
    await sleep(10)
    log.length = 0
    people.data[3] = { ...alan, name: 'Alan T.' }
    people.emit('patched', { id: 3 })
    await waitForEmissions()
    await sleep(60)
    t.is((detail.getSnapshot().data as Person).name, 'Alan T.', order)
    t.is(rows(active)[1]!.name, 'Alan T.', order)
    t.deepEqual(log.filter(notRoot), [], `only the root asked the server (${order})`)
  }
})

test('root-only: an event during the root first load costs only root requests', async t => {
  const { figbird, people, slow, log } = app(t, undefined, {
    reconcileCooldown: 50,
  })
  slow.ms = 20
  const root = figbird.query(q.people.all())
  t.teardown(root.subscribe(() => {}))
  await sleep(5)
  await people.patch(1, { name: 'Ada L.' })
  await waitForEmissions()
  await waitFor(() => root.getSnapshot().status === 'success', 'root')
  slow.ms = 0
  // The root owes its trailing reconcile; reads mount meanwhile.
  const active = figbird.query(q.people.where({ status: 'active' }).orderBy('id'))
  t.teardown(active.subscribe(() => {}))
  const detail = figbird.query(q.people.get(3))
  t.teardown(detail.subscribe(() => {}))
  await sleep(150)
  t.deepEqual(ids(active), [1, 3])
  t.deepEqual(log.filter(notRoot), [], 'only the root asked the server')
})

for (const trigger of ['an id-only event', 'a reconnect'] as const) {
  test(`twin lists share one refetch after ${trigger}`, async t => {
    const { figbird, io, people, slow, log } = app(t)
    const byName = await load(
      t,
      figbird.query(q.people.where({ status: 'active' }).orderBy('name').all()),
    )
    const plain = await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
    await sleep(10)
    log.length = 0
    slow.ms = 10
    people.data[2] = { ...grace, status: 'active' }
    if (trigger === 'a reconnect') io.emit('reconnect')
    else people.emit('patched', { id: 2 })
    await waitForEmissions()
    await sleep(100)
    t.false(byName.getSnapshot().isFetching || plain.getSnapshot().isFetching)
    t.deepEqual([...ids(byName)].sort(), [1, 2, 3])
    t.deepEqual([...ids(plain)].sort(), [1, 2, 3])
    t.is(log.length, 1, 'one request answers both lists')
  })
}

test('a list whose unmounted twin is owed a refetch still answers narrower reads', async t => {
  const { figbird, people, log } = app(t)
  await load(t, figbird.query(q.people.where({ status: 'active' }).orderBy('name').all()))
  const twin = figbird.query(q.people.where({ status: 'active' }).all())
  const off = twin.subscribe(() => {})
  await waitFor(() => twin.getSnapshot().status === 'success', 'the twin to load')
  off()
  await sleep(10)
  people.data[2] = { ...grace, status: 'active' }
  people.emit('patched', { id: 2 })
  await waitForEmissions()
  await sleep(60)
  log.length = 0
  const narrower = await load(
    t,
    figbird.query(q.people.where({ status: 'active', teamId: 1 }).all()),
  )
  const detail = await load(t, figbird.query(q.people.get(3)))
  await sleep(60)
  t.deepEqual([...ids(narrower)].sort(), [1, 2])
  t.is((detail.getSnapshot().data as Person).id, 3)
  t.deepEqual(log, [], 'answered from the mounted list')
})

test("a list's refetch that drops a row answers its twin with no second request", async t => {
  const { figbird, people, slow, log } = app(t)
  const byName = await load(
    t,
    figbird.query(q.people.where({ status: 'active' }).orderBy('name').all()),
  )
  const plain = await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  await sleep(10)
  log.length = 0
  slow.ms = 10
  // The row leaves the filter with no event.
  people.data[3] = { ...alan, status: 'archived' }
  byName.refetch()
  await sleep(100)
  t.false(byName.getSnapshot().isFetching || plain.getSnapshot().isFetching)
  t.deepEqual(ids(byName), [1])
  t.deepEqual(ids(plain), [1])
  t.is(log.length, 1, 'one request answers both lists')
})
