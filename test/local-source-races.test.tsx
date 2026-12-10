import test from 'ava'
import { EventEmitter } from 'node:events'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib'
import { flushTasks } from './clock.js'
import { createTestApp, mockFeathers, waitFor, type TestItem } from './helpers'

interface Person extends TestItem {
  id: number
  name: string
  status: string
  teamId: number
  managerId: number | null
}
const schema = createSchema({
  services: { people: service<{ item: Person }>() },
})
const { q } = createHooks(schema)

const ada: Person = { id: 1, name: 'Ada', status: 'active', teamId: 1, managerId: null }
const grace: Person = { id: 2, name: 'Grace', status: 'archived', teamId: 1, managerId: 1 }
const alan: Person = { id: 3, name: 'Alan', status: 'active', teamId: 2, managerId: 1 }

interface Readable {
  subscribe(fn: () => void, options?: { staleTime?: number }): () => void
  getSnapshot(): { status: string; isFetching: boolean }
}
async function load<R extends Readable>(t: { teardown(fn: () => void): void }, ref: R): Promise<R> {
  t.teardown(ref.subscribe(() => {}))
  await waitFor(() => ref.getSnapshot().status !== 'loading', 'the query to load')
  return ref
}

function reconnectApp(t: { teardown(fn: () => void): void }, opts: Record<string, unknown> = {}) {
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

test('a narrower find loaded alongside its (slower) list is revalidated when the list fails its reconnect refetch', async t => {
  const { figbird, io, people } = reconnectApp(t)
  const find = people.find.bind(people)
  let failNext = false
  let failed = false
  const isList = (query: Record<string, unknown>) =>
    query.status === 'active' && query.teamId === undefined
  people.find = async (params: { query?: Record<string, unknown> }) => {
    const query = params?.query ?? {}
    if (isList(query)) {
      if (failNext) {
        failNext = false
        failed = true
        throw new Error('offline')
      }
      // The bigger list answers a little later than the narrower find.
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    return find(params)
  }
  // Both mount together, the list first; the narrower find's response lands first.
  const activeRef = figbird.query(q.people.where({ status: 'active' }).all())
  const teamRef = figbird.query(q.people.where({ status: 'active', teamId: 2 }).orderBy('id').all())
  t.teardown(activeRef.subscribe(() => {}))
  t.teardown(teamRef.subscribe(() => {}))
  await waitFor(
    () =>
      activeRef.getSnapshot().status === 'success' && teamRef.getSnapshot().status === 'success',
    'load',
  )
  await flushTasks()
  t.is(people.counts.find, 2)

  // Missed while disconnected; then the list's own refetch fails.
  people.data[3] = { ...alan, name: 'Alan T.' }
  failNext = true
  io.emit('reconnect')
  await waitFor(() => failed, 'the list refetch to fail')
  await new Promise(resolve => setTimeout(resolve, 100))
  t.is(activeRef.getSnapshot().isFetching, false)
  t.is(teamRef.getSnapshot().isFetching, false)
  t.is(
    (teamRef.getSnapshot() as { data?: Person[] }).data?.[0]?.name,
    'Alan T.',
    'the narrower find follows the server',
  )
})

for (const order of ['sorted-first', 'plain-first'] as const) {
  test(`two .all() lists with the same filter and different order both follow a reconnect (${order})`, async t => {
    const { figbird, io, people } = reconnectApp(t)
    // Another list that will also return the new row, and answers first.
    await load(t, figbird.query(q.people.where({ teamId: 2 }).all()))
    const sortedRef = figbird.query(q.people.where({ status: 'active' }).orderBy('name').all())
    const plainRef = figbird.query(q.people.where({ status: 'active' }).all())
    const refs = order === 'sorted-first' ? [sortedRef, plainRef] : [plainRef, sortedRef]
    // Mounted together, as two components on one page would be.
    for (const ref of refs) t.teardown(ref.subscribe(() => {}))
    await waitFor(() => refs.every(ref => ref.getSnapshot().status === 'success'), 'load')
    await new Promise(resolve => setTimeout(resolve, 30))
    const names = (ref: typeof sortedRef) =>
      ((ref.getSnapshot() as { data?: Person[] }).data ?? []).map(p => p.name).sort()
    t.deepEqual(names(sortedRef), ['Ada', 'Alan'])

    // Created while disconnected: no event.
    people.data[4] = { id: 4, name: 'Edsger', status: 'active', teamId: 2, managerId: 1 }
    io.emit('reconnect')
    await new Promise(resolve => setTimeout(resolve, 100))
    t.false(sortedRef.getSnapshot().isFetching)
    t.false(plainRef.getSnapshot().isFetching)
    t.deepEqual(names(sortedRef), ['Ada', 'Alan', 'Edsger'], 'sorted list')
    t.deepEqual(names(plainRef), ['Ada', 'Alan', 'Edsger'], 'plain list')
  })
}

test('figbird.refetch(service) reaches the server for reads an unmounted list could answer', async t => {
  const { figbird, feathers } = createTestApp(
    schema,
    { people: { data: { 1: ada, 2: grace, 3: alan } } },
    { queryAwareFind: true },
  )
  const people = feathers.service('people')
  // A page and a detail view, created before the list.
  const page = await load(
    t,
    figbird.query(q.people.where({ status: 'active' }).orderBy('name').limit(2)),
  )
  const detail = await load(t, figbird.query(q.people.get(3)))
  // A list mounts, loads, and unmounts; it stays cached (gcTime) with no subscribers.
  const list = figbird.query(q.people.where({ status: 'active' }).all())
  const unsubscribe = list.subscribe(() => {})
  await waitFor(() => list.getSnapshot().status === 'success', 'the list')
  unsubscribe()
  await flushTasks()

  // A change figbird cannot observe, then the documented escape hatch.
  people.data[3] = { ...alan, name: 'Alan T.' }
  const gets = people.counts.get
  figbird.refetch('people')
  await new Promise(resolve => setTimeout(resolve, 50))
  t.false(page.getSnapshot().isFetching)
  t.false(detail.getSnapshot().isFetching)
  t.is((detail.getSnapshot() as { data?: Person }).data?.name, 'Alan T.', 'the get')
  t.deepEqual(
    ((page.getSnapshot() as { data?: Person[] }).data ?? []).map(p => p.name),
    ['Ada', 'Alan T.'],
    'the page',
  )
  t.is(people.counts.get, gets + 1, 'the get asked the server')
})

function deferredP<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('two lists with the same filter mounted together fetch once each', async t => {
  const { figbird, feathers } = createTestApp(
    schema,
    { people: { data: { 1: ada, 2: grace, 3: alan } } },
    { queryAwareFind: true },
  )
  const people = feathers.service('people')
  const sortedRef = figbird.query(q.people.where({ status: 'active' }).orderBy('name').all())
  const plainRef = figbird.query(q.people.where({ status: 'active' }).all())
  t.teardown(sortedRef.subscribe(() => {}))
  t.teardown(plainRef.subscribe(() => {}))
  await new Promise(resolve => setTimeout(resolve, 60))
  t.is(people.counts.find, 2)
})

test('optimistic patch out of a filtered list and its rollback reach derived reads', async t => {
  const { figbird, feathers } = createTestApp(
    schema,
    { people: { data: { 1: ada, 2: grace, 3: alan } } },
    { queryAwareFind: true },
  )
  const people = feathers.service('people')
  await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  const team = await load(t, figbird.query(q.people.where({ status: 'active', teamId: 2 }).all()))
  const page = await load(
    t,
    figbird.query(q.people.where({ status: 'active' }).orderBy('name', 'desc').limit(1)),
  )
  const detail = await load(t, figbird.query(q.people.get(3)))
  t.is(people.counts.get, 0)
  const data = (ref: { getSnapshot(): unknown }) => (ref.getSnapshot() as { data?: unknown }).data

  const gate = deferredP<Person>()
  people.patch = (() => gate.promise) as never
  const patch = figbird.m.people.patch(3, { status: 'archived' })
  await flushTasks()
  t.deepEqual(data(team), [])
  t.like(data(page), [{ id: 1 }])
  t.like(data(detail), { status: 'archived' })
  // A get mounted during the optimistic state.
  const during = figbird.query(q.people.get(3))
  t.teardown(during.subscribe(() => {}))

  gate.reject(new Error('rejected'))
  await t.throwsAsync(patch, { message: 'rejected' })
  await new Promise(resolve => setTimeout(resolve, 30))
  t.deepEqual(data(team), [alan])
  t.deepEqual(data(page), [alan])
  t.deepEqual(data(detail), alan)

  // Optimistic create into the list, rejected.
  const createGate = deferredP<Person>()
  people.create = (() => createGate.promise) as never
  const create = figbird.m.people.create({
    id: 9,
    name: 'Zed',
    status: 'active',
    teamId: 2,
    managerId: null,
  })
  await flushTasks()
  t.like(data(team), [{ id: 3 }, { id: 9 }])
  t.like(data(page), [{ id: 9 }])
  createGate.reject(new Error('rejected'))
  await t.throwsAsync(create, { message: 'rejected' })
  await new Promise(resolve => setTimeout(resolve, 30))
  t.deepEqual(data(team), [alan])
  t.deepEqual(data(page), [alan])

  // Optimistic remove, rejected.
  const removeGate = deferredP<Person>()
  people.remove = (() => removeGate.promise) as never
  const remove = figbird.m.people.remove(3)
  await flushTasks()
  t.deepEqual(data(team), [])
  removeGate.reject(new Error('rejected'))
  await t.throwsAsync(remove, { message: 'rejected' })
  await new Promise(resolve => setTimeout(resolve, 30))
  t.deepEqual(data(team), [alan])
  t.deepEqual(data(page), [alan])
  t.deepEqual(data(detail), alan)
})

test('a list is trusted again after a suspect row returns to it by a realtime event', async t => {
  const { figbird, feathers } = createTestApp(
    schema,
    { people: { data: { 1: ada, 2: grace, 3: alan } } },
    { queryAwareFind: true },
  )
  const people = feathers.service('people')
  const active = await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  // A snapshot holds Alan too; it never refetches.
  await load(t, figbird.query(q.people.where({ teamId: 2 }).all().snapshot()))

  people.data[3] = { ...alan, status: 'archived' }
  active.refetch()
  await waitFor(() => !active.getSnapshot().isFetching, 'refetch')
  await flushTasks()
  // Alan is activated again, with an event.
  await people.patch(3, { status: 'active' })
  await waitFor(
    () => ((active.getSnapshot() as { data?: Person[] }).data ?? []).length === 2,
    'the event',
  )
  const gets = people.counts.get
  const detail = figbird.query(q.people.get(1))
  t.teardown(detail.subscribe(() => {}, { staleTime: 0 }))
  await new Promise(resolve => setTimeout(resolve, 30))
  t.is(people.counts.get, gets, 'get(1) of a row the list holds needs no request')
})

test('with no snapshot holding the row, a list is trusted again after a suspect row returns to it by a realtime event', async t => {
  const { figbird, feathers } = createTestApp(
    schema,
    { people: { data: { 1: ada, 2: grace, 3: alan } } },
    { queryAwareFind: true },
  )
  const people = feathers.service('people')
  const active = await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  // A snapshot holds Alan too; it never refetches.

  people.data[3] = { ...alan, status: 'archived' }
  active.refetch()
  await waitFor(() => !active.getSnapshot().isFetching, 'refetch')
  await flushTasks()
  // Alan is activated again, with an event.
  await people.patch(3, { status: 'active' })
  await waitFor(
    () => ((active.getSnapshot() as { data?: Person[] }).data ?? []).length === 2,
    'the event',
  )
  const gets = people.counts.get
  const detail = figbird.query(q.people.get(1))
  t.teardown(detail.subscribe(() => {}, { staleTime: 0 }))
  await new Promise(resolve => setTimeout(resolve, 30))
  t.is(people.counts.get, gets, 'get(1) of a row the list holds needs no request')
})

test('an unsorted .all() keeps one order across a reconnect and an event', async t => {
  const { figbird, io, people } = reconnectApp(t)
  // Created first, so it reconciles before the list after a reconnect.
  const team = figbird.query(q.people.where({ status: 'active', teamId: { $in: [1, 2] } }).all())
  t.teardown(team.subscribe(() => {}))
  await waitFor(() => team.getSnapshot().status === 'success', 'team')
  const order = () => ((team.getSnapshot() as { data?: Person[] }).data ?? []).map(p => p.id)
  const orders: number[][] = [order()]
  await load(t, figbird.query(q.people.where({ status: 'active' }).orderBy('name', 'desc').all()))
  await flushTasks()
  orders.push(order())
  await people.patch(1, { managerId: 3 })
  await new Promise(resolve => setTimeout(resolve, 30))
  orders.push(order())
  io.emit('reconnect')
  await new Promise(resolve => setTimeout(resolve, 60))
  orders.push(order())
  await people.patch(1, { managerId: null })
  await new Promise(resolve => setTimeout(resolve, 30))
  orders.push(order())
  for (const o of orders) t.deepEqual(o, orders[0])
})

test('query.refetch() of a get a filtered list holds makes no request', async t => {
  const { figbird, feathers } = createTestApp(
    schema,
    { people: { data: { 1: ada, 2: grace, 3: alan } } },
    { queryAwareFind: true },
  )
  const people = feathers.service('people')
  await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  const detail = await load(t, figbird.query(q.people.get(3)))
  people.data[3] = { ...alan, name: 'Alan T.' }
  detail.refetch()
  await new Promise(resolve => setTimeout(resolve, 40))
  t.is(people.counts.get, 0)
  t.like(detail.getSnapshot().data, { name: 'Alan' })
})

test('a narrower find is revalidated when the unfiltered root fails its reconnect refetch', async t => {
  const { figbird, io, people } = reconnectApp(t)
  const find = people.find.bind(people)
  let failNext = false
  let failed = false
  people.find = async (params: { query?: Record<string, unknown> }) => {
    if (params?.query?.teamId === undefined) {
      if (failNext) {
        failNext = false
        failed = true
        throw new Error('offline')
      }
      // The root answers later than the narrower find.
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    return find(params)
  }
  const root = figbird.query(q.people.all())
  const team = figbird.query(q.people.where({ teamId: 2 }).orderBy('id').all())
  t.teardown(root.subscribe(() => {}))
  t.teardown(team.subscribe(() => {}))
  await waitFor(
    () => root.getSnapshot().status === 'success' && team.getSnapshot().status === 'success',
    'load',
  )
  await flushTasks()

  people.data[3] = { ...alan, name: 'Alan T.' }
  failNext = true
  io.emit('reconnect')
  await waitFor(() => failed, 'the root refetch to fail')
  await waitFor(
    () => (team.getSnapshot() as { data?: Person[] }).data?.[0]?.name === 'Alan T.',
    'the narrower find to follow the server',
  )
  t.pass()
})
