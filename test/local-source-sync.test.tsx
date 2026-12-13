import test from 'ava'
import { EventEmitter } from 'node:events'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib'
import { flushTasks } from './clock'
import { deferred } from './mutation-test-helpers'
import { createTestApp, mockFeathers, waitFor, waitForEmissions, type TestItem } from './helpers'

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
  return { figbird, io, people: feathers.service('people') }
}

test('a filtered list reconciled from the unmounted root follows a reconnect when the root is collected mid-refetch', async t => {
  const { figbird, io, people } = app(
    t,
    { 1: { id: 1, name: 'a', status: 'active' } },
    { gcTime: 40 },
  )
  const find = people.find.bind(people)
  let slowRoot = false
  people.find = async (params: { query?: { status?: unknown } }) => {
    if (slowRoot && params?.query?.status === undefined) await sleep(80)
    return find(params as never)
  }
  const root = figbird.query(q.people.all())
  const unmountRoot = root.subscribe(() => {})
  await waitFor(() => root.getSnapshot().status === 'success', 'root')
  const active = await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  t.deepEqual(ids(active), [1])

  unmountRoot()
  await sleep(10)
  // Created while disconnected.
  people.data[2] = { id: 2, name: 'b', status: 'active' }
  slowRoot = true
  io.emit('reconnect')
  await sleep(200)
  t.false(active.getSnapshot().isFetching)
  t.deepEqual(ids(active), [1, 2], 'the list follows the server after the reconnect')
})

test('reads mounted after the root fails its reconnect refetch follow the server', async t => {
  const { figbird, io, people } = app(t)
  const find = people.find.bind(people)
  let failUnfiltered = false
  people.find = async (params: { query?: Record<string, unknown> }) => {
    if (failUnfiltered && params?.query?.status === undefined) throw new Error('offline')
    return find(params)
  }
  // The filtered list loads from the server first, then the unfiltered root.
  const active = await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  const root = await load(t, figbird.query(q.people.all()))
  await sleep(10)

  // Missed while disconnected.
  people.data[3] = { ...alan, name: 'Alan T.', status: 'archived' }
  people.data[2] = { ...grace, status: 'active' }
  failUnfiltered = true
  io.emit('reconnect')
  await sleep(60)
  t.truthy(root.getSnapshot().error, 'the root failed')

  const names = (ref: Readable) =>
    rows(ref)
      .map(person => person.name)
      .sort()
  const detail = await load(t, figbird.query(q.people.get(3)))
  const team = await load(t, figbird.query(q.people.where({ status: 'active', teamId: 1 }).all()))
  await sleep(60)
  t.deepEqual(names(active), ['Ada', 'Grace'], 'the list follows the server')
  t.deepEqual(names(team), ['Ada', 'Grace'], 'a narrower find follows the server')
  t.is((detail.getSnapshot().data as Person).name, 'Alan T.', 'a get follows the server')
})

test('an offset window follows a row that left its filter after the cached copy went stale over a reconnect', async t => {
  const { figbird, io, people } = app(t, {
    1: { id: 1, name: 'a', status: 'active' },
    2: { id: 2, name: 'b', status: 'active' },
    3: { id: 3, name: 'c', status: 'active' },
    4: { id: 4, name: 'd', status: 'active' },
  })
  const ref = await load(
    t,
    figbird.query(q.people.where({ status: 'active' }).orderBy('name').limit(2).skip(1)),
  )
  const names = () => rows(ref).map(person => person.name)
  t.deepEqual(names(), ['b', 'c'])

  // A row created beyond the window: the event caches it.
  await people.create({ id: 9, name: 'z', status: 'active' })
  await waitForEmissions()
  await sleep(20)
  t.deepEqual(names(), ['b', 'c'])

  // Renamed while disconnected, so it now sorts first.
  people.data[9] = { ...(people.data[9] as Person), name: '0' }
  io.emit('reconnect')
  await sleep(40)
  t.deepEqual(names(), ['a', 'b'])

  // It leaves the filter, with an event: the window shifts back.
  await people.patch(9, { status: 'archived' })
  await waitForEmissions()
  await sleep(40)
  t.deepEqual(names(), ['b', 'c'])
})

for (const kind of ['patch', 'remove'] as const) {
  test(`a rejected optimistic ${kind} does not put back a row the list dropped`, async t => {
    const { figbird, feathers } = createTestApp(
      schema,
      {
        people: {
          data: {
            1: { id: 1, name: 'a', status: 'active' },
            3: { id: 3, name: 'c', status: 'active' },
          },
        },
      },
      { queryAwareFind: true },
    )
    const people = feathers.service('people')
    const ref = await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
    t.deepEqual(ids(ref), [1, 3])

    // Changed with no event; the refetch drops the row from the list.
    people.data[3] = { ...(people.data[3] as Person), status: 'invited' }
    figbird.refetch('people')
    await sleep(30)
    t.deepEqual(ids(ref), [1])

    people[kind] = (async () => {
      await sleep(5)
      throw new Error('rejected')
    }) as never
    const mutation =
      kind === 'patch' ? figbird.m.people.patch(3, { name: 'cc' }) : figbird.m.people.remove(3)
    await t.throwsAsync(mutation, { message: 'rejected' })
    await sleep(30)
    t.deepEqual(ids(ref), [1], 'the server still has the row as invited')
  })
}

for (const trigger of ['reconnect', 'refetch(service)'] as const) {
  test(`only gets of rows already on a slow page wait for it after ${trigger}`, async t => {
    const { figbird, io, people } = app(t)
    const page = await load(t, figbird.query(q.people.where({ id: 2 }).limit(1)))
    const adaRef = await load(t, figbird.query(q.people.get(1)))
    const graceRef = await load(t, figbird.query(q.people.get(2)))
    const { get, find } = people.counts
    const release = deferred<void>()
    const findPage = people.find.bind(people)
    people.find = async params => {
      const result = await findPage(params)
      await release.promise
      return result
    }
    people.data[1] = { ...ada, name: 'Ada L.' }
    people.data[2] = { ...grace, name: 'Grace H.' }

    if (trigger === 'reconnect') io.emit('reconnect')
    else figbird.refetch('people')
    await waitFor(() => people.counts.find > find, 'the page request')
    await flushTasks()
    try {
      t.true(page.getSnapshot().isFetching)
      t.is(adaRef.getSnapshot().data?.name, 'Ada L.')
      t.is(graceRef.getSnapshot().data?.name, 'Grace')
      t.is(people.counts.get - get, 1)
    } finally {
      release.resolve()
    }
    await waitFor(() => graceRef.getSnapshot().data?.name === 'Grace H.', 'the covered get')
    await flushTasks()
    t.is(people.counts.get - get, 1)
    t.is(people.counts.find - find, 1)
  })

  test(`gets of rows a list brings back need no request of their own after ${trigger}`, async t => {
    const { figbird, io, people } = app(t)
    const active = await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
    const adaRef = await load(t, figbird.query(q.people.get(1)))
    const alanRef = await load(t, figbird.query(q.people.get(3)))
    // Not in the list: nothing else will bring this row back.
    const graceRef = await load(t, figbird.query(q.people.get(2)))
    const counts = { find: people.counts.find, get: people.counts.get }

    // Changed while disconnected, with no event.
    people.data[1] = { ...ada, name: 'Ada L.' }
    people.data[2] = { ...grace, name: 'Grace H.' }
    if (trigger === 'reconnect') io.emit('reconnect')
    else figbird.refetch('people')
    await waitFor(() => (graceRef.getSnapshot().data as Person).name === 'Grace H.', 'the lone get')
    await waitFor(
      () => [active, adaRef, alanRef, graceRef].every(ref => !ref.getSnapshot().isFetching),
      'the reads to settle',
    )

    t.is((adaRef.getSnapshot().data as Person).name, 'Ada L.')
    t.deepEqual(
      { find: people.counts.find - counts.find, get: people.counts.get - counts.get },
      { find: 1, get: 1 },
      'the list, and the one get whose row no list holds',
    )
  })
}

test('a get asks for itself when the list that holds its row fails its reconnect refetch', async t => {
  const { figbird, io, people } = app(t)
  await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  const adaRef = await load(t, figbird.query(q.people.get(1)))
  const gets = people.counts.get

  people.data[1] = { ...ada, name: 'Ada L.' }
  const find = people.find.bind(people)
  people.find = async () => {
    throw new Error('offline')
  }
  t.teardown(() => {
    people.find = find
  })
  io.emit('reconnect')
  await waitFor(() => (adaRef.getSnapshot().data as Person).name === 'Ada L.', 'the get')
  t.is(people.counts.get - gets, 1)
})

test('a get asks for itself when the list refetch no longer holds its row', async t => {
  const { figbird, io, people } = app(t)
  const active = await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  const alanRef = await load(t, figbird.query(q.people.get(3)))
  const gets = people.counts.get

  people.data[3] = { ...alan, status: 'archived' }
  io.emit('reconnect')
  await waitFor(() => (alanRef.getSnapshot().data as Person).status === 'archived', 'the get')
  t.deepEqual(ids(active), [1])
  t.is(people.counts.get - gets, 1)
})

test('query.refetch() of a get always asks the server', async t => {
  const { figbird, people } = app(t)
  await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  const adaRef = await load(t, figbird.query(q.people.get(1)))
  const gets = people.counts.get
  ;(adaRef as unknown as { refetch(): void }).refetch()
  await waitFor(() => people.counts.get === gets + 1, 'the request')
  t.pass()
})

test('gets out together after a reconnect each ask once, though one of their rows changed', async t => {
  const { figbird, io, people } = app(t)
  const refs = [1, 2, 3].map(id => figbird.query(q.people.get(id)))
  for (const ref of refs) await load(t, ref)
  const gets = people.counts.get

  people.data[1] = { ...ada, name: 'Ada L.' }
  io.emit('reconnect')
  await waitFor(() => (refs[0]!.getSnapshot().data as Person).name === 'Ada L.', 'the change')
  await waitFor(() => refs.every(ref => !ref.getSnapshot().isFetching), 'the gets to settle')
  await sleep(20)
  t.is(people.counts.get - gets, 3)
})
