import test from 'ava'
import { EventEmitter } from 'node:events'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib'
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
const settled = (...refs: Readable[]) =>
  waitFor(() => refs.every(ref => !ref.getSnapshot().isFetching), 'the reads to settle')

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

test('reads answered from the root wait for its reconnect refetch: one request in all', async t => {
  const { figbird, io, people } = app(t)
  const root = await load(t, figbird.query(q.people.all()))
  const active = await load(t, figbird.query(q.people.where({ status: 'active' }).orderBy('id')))
  const team = await load(t, figbird.query(q.people.where({ teamId: 1 }).orderBy('id').all()))
  const detail = await load(t, figbird.query(q.people.get(3)))
  const counts = { find: people.counts.find, get: people.counts.get }
  t.deepEqual(counts, { find: 1, get: 0 })

  // Missed while disconnected.
  people.data[3] = { ...alan, name: 'Alan T.', teamId: 1 }
  io.emit('reconnect')
  await waitFor(() => (detail.getSnapshot().data as Person).name === 'Alan T.', 'the get')
  await settled(root, active, team, detail)
  t.deepEqual(ids(active), [1, 3])
  t.deepEqual(ids(team), [1, 2, 3])
  t.deepEqual({ find: people.counts.find, get: people.counts.get }, { find: 2, get: 0 })
})

test('figbird.refetch(service) asks the server once when the root answers every read', async t => {
  const { figbird, people } = app(t)
  const root = await load(t, figbird.query(q.people.all()))
  const active = await load(t, figbird.query(q.people.where({ status: 'active' }).orderBy('id')))
  const team = await load(t, figbird.query(q.people.where({ teamId: 1 }).orderBy('id').all()))
  const detail = await load(t, figbird.query(q.people.get(3)))
  t.deepEqual({ find: people.counts.find, get: people.counts.get }, { find: 1, get: 0 })

  // Written out of band, with no event.
  people.data[3] = { ...alan, name: 'Alan T.', teamId: 1 }
  figbird.refetch('people')
  await waitFor(() => (detail.getSnapshot().data as Person).name === 'Alan T.', 'the get')
  await settled(root, active, team, detail)
  t.deepEqual(ids(team), [1, 2, 3])
  t.deepEqual({ find: people.counts.find, get: people.counts.get }, { find: 2, get: 0 })
})

test('a row a list drops is asked again only by the queries that hold it', async t => {
  const { figbird, people } = app(t)
  const active = await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  await load(t, figbird.query(q.people.where({ status: 'archived' }).all()))
  const alanRef = await load(t, figbird.query(q.people.get(3)))
  await load(t, figbird.query(q.people.get(1)))
  const counts = { find: people.counts.find, get: people.counts.get }

  // Changed with no event; the list's own refetch drops the row.
  people.data[3] = { ...alan, status: 'archived' }
  ;(active as unknown as { refetch(): void }).refetch()
  await waitFor(() => (alanRef.getSnapshot().data as Person).status === 'archived', 'the get')
  await settled(active, alanRef)
  t.deepEqual(ids(active), [1])
  t.deepEqual(
    { find: people.counts.find - counts.find, get: people.counts.get - counts.get },
    { find: 1, get: 1 },
    'the list refetched, and only the get of the dropped row asked again',
  )
})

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

test('a narrower list is not overwritten by an older response of the list it narrows', async t => {
  const { figbird, io, people } = app(t, {
    1: { id: 1, name: 'a', status: 'active' },
    2: { id: 2, name: 'b', status: 'archived' },
  })
  const find = people.find.bind(people)
  let holdWide: Array<() => void> | null = null
  let failWide = false
  people.find = async (params: { query?: { status?: unknown } }) => {
    const wide = typeof params?.query?.status === 'object'
    if (wide && failWide) throw new Error('offline')
    // The server computes the response now; the wide list's arrives late.
    const result = await find(params as never)
    if (wide && holdWide) await new Promise<void>(resolve => holdWide!.push(resolve))
    return result
  }
  const wide = await load(
    t,
    figbird.query(q.people.where({ status: { $in: ['active', 'archived'] } }).all()),
  )
  const archived = await load(t, figbird.query(q.people.where({ status: 'archived' }).all()))
  t.deepEqual(ids(archived), [2])

  // Disconnected: an archived row is created with no event. The wide list's
  // reconnect response is computed now and arrives late.
  people.data[3] = { id: 3, name: 'c', status: 'archived', updatedAt: 1 }
  holdWide = []
  io.emit('reconnect')
  await sleep(20)
  t.deepEqual(ids(archived), [2], 'the narrower list waits for the wide list it narrows')

  // Disconnected again: the row leaves both filters.
  people.data[3] = { ...(people.data[3] as Person), status: 'invited', updatedAt: 2 }
  io.emit('reconnect')
  await sleep(20)
  t.deepEqual(ids(archived), [2], 'the narrower list asked the server')

  // The wide list's older response lands, then its follow-up fails.
  failWide = true
  const held = holdWide
  holdWide = null
  for (const release of held) release()
  await sleep(40)
  t.truthy(wide.getSnapshot().error, 'the wide list failed its follow-up')
  t.false(archived.getSnapshot().isFetching)
  t.deepEqual(ids(archived), [2], 'the narrower list shows what the server last told it')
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
