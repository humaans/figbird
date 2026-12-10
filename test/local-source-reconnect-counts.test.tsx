// Request counts on reconnect / refetch(service) when a row silently left one list
// while another query still holds it.
import test from 'ava'
import { EventEmitter } from 'node:events'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib'
import { mockFeathers, waitFor, type TestItem } from './helpers'

interface Person extends TestItem {
  id: number
  name: string
  status: string
  teamId: number
}
const schema = createSchema({ services: { people: service<{ item: Person }>() } })
const { q } = createHooks(schema)
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** Waits for the expected requests, then a little longer to catch any extra. */
async function settle(calls: string[], expected: number): Promise<void> {
  await waitFor(() => calls.length >= expected, `${expected} requests`)
  await sleep(60)
}

function app(t: { teardown(fn: () => void): void }, delay = 5) {
  const feathers = mockFeathers(
    {
      people: {
        data: {
          1: { id: 1, name: 'a', status: 'active', teamId: 2 },
          2: { id: 2, name: 'b', status: 'active', teamId: 2 },
          3: { id: 3, name: 'c', status: 'active', teamId: 1 },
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
  const people = feathers.service('people')
  const find = people.find.bind(people)
  const get = people.get.bind(people)
  const calls: string[] = []
  people.find = (async (params: { query?: Record<string, unknown> }) => {
    calls.push('find ' + JSON.stringify(params?.query ?? {}))
    const result = await find(params as never)
    await sleep(delay)
    return result
  }) as never
  people.get = (async (id: number, params: never) => {
    calls.push('get ' + id)
    const result = await get(id, params)
    await sleep(delay)
    return result
  }) as never
  const mount = async (query: unknown) => {
    const ref = figbird.query(query as Parameters<typeof figbird.query>[0])
    t.teardown(ref.subscribe(() => {}))
    await waitFor(() => ref.getSnapshot().status === 'success', 'load')
    return ref
  }
  return { figbird, io, people, calls, mount }
}

for (const trigger of ['reconnect', 'refetch(service)'] as const) {
  test(`two overlapping lists, a row silently leaves one: ${trigger} costs one request per list`, async t => {
    const { figbird, io, people, calls, mount } = app(t)
    const active = await mount(q.people.where({ status: 'active' }).all())
    const team2 = await mount(q.people.where({ teamId: 2 }).all())
    await sleep(20)
    calls.length = 0
    people.data[1] = { id: 1, name: 'a', status: 'archived', teamId: 2 }
    if (trigger === 'reconnect') io.emit('reconnect')
    else figbird.refetch('people')
    await settle(calls, 2)
    t.deepEqual(
      (active.getSnapshot().data as Person[]).map(p => p.id),
      [2, 3],
    )
    t.is((team2.getSnapshot().data as Person[]).find(p => p.id === 1)?.status, 'archived')
    t.log(calls)
    t.is(calls.length, 2, calls.join(' | '))
  })

  test(`a list and a window, a row silently leaves the list: ${trigger} costs one request each`, async t => {
    const { figbird, io, people, calls, mount } = app(t)
    await mount(q.people.where({ status: 'active' }).all())
    await mount(q.people.where({ teamId: 2 }).orderBy('name').limit(5))
    await sleep(20)
    calls.length = 0
    people.data[1] = { id: 1, name: 'a', status: 'archived', teamId: 2 }
    if (trigger === 'reconnect') io.emit('reconnect')
    else figbird.refetch('people')
    await settle(calls, 2)
    t.log(calls)
    t.is(calls.length, 2, calls.join(' | '))
  })

  test(`a list and a get of a row that silently left it: ${trigger} costs two requests`, async t => {
    const { figbird, io, people, calls, mount } = app(t)
    await mount(q.people.where({ status: 'active' }).all())
    const detail = await mount(q.people.get(1))
    await sleep(20)
    calls.length = 0
    people.data[1] = { id: 1, name: 'a', status: 'archived', teamId: 2 }
    if (trigger === 'reconnect') io.emit('reconnect')
    else figbird.refetch('people')
    await settle(calls, 2)
    await waitFor(
      () => (detail.getSnapshot().data as Person).status === 'archived',
      'the get to follow the server',
    )
    t.log(calls)
    t.is(calls.length, 2, calls.join(' | '))
  })

  test(`nothing changed, list + narrower find + get + window: ${trigger}`, async t => {
    const { figbird, io, calls, mount } = app(t)
    await mount(q.people.where({ status: 'active' }).all())
    await mount(q.people.where({ status: 'active', teamId: 2 }).all())
    await mount(q.people.get(1))
    await mount(q.people.where({ status: 'active' }).orderBy('name').limit(2))
    await sleep(20)
    t.log('initial', calls)
    calls.length = 0
    if (trigger === 'reconnect') io.emit('reconnect')
    else figbird.refetch('people')
    await settle(calls, 1)
    t.log(calls)
    t.is(calls.length, 1, calls.join(' | '))
  })
}

test('a list refetch that drops a row asks a holder whose older request is still out', async t => {
  const { people, mount } = app(t)
  const active = await mount(q.people.where({ status: 'active' }).all())
  const person = await mount(q.people.get(1).server())

  // The get's request reads the row before it changes, and lands after the list's.
  let release!: () => void
  const held = new Promise<void>(resolve => (release = resolve))
  const get = people.get
  people.get = (async (id: number, params: never) => {
    const result = await get(id, params)
    await held
    return result
  }) as never
  person.refetch()
  await waitFor(() => person.getSnapshot().isFetching, 'the held get')
  people.get = get

  people.data[1] = { id: 1, name: 'a', status: 'archived', teamId: 2 }
  active.refetch()
  await waitFor(() => !active.getSnapshot().isFetching, 'the list refetch')
  release()
  await waitFor(
    () => (person.getSnapshot().data as Person | null)?.status === 'archived',
    'the get to follow the server',
  )
  t.pass()
})

test('a seeded ids list that drops a row asks a holder whose older request is still out', async t => {
  const { people, mount } = app(t)
  await mount(q.people.where({ status: 'active' }).all())
  const person = await mount(q.people.get(1).server())

  let release!: () => void
  const held = new Promise<void>(resolve => (release = resolve))
  const get = people.get
  people.get = (async (id: number, params: never) => {
    const result = await get(id, params)
    await held
    return result
  }) as never
  person.refetch()
  await waitFor(() => person.getSnapshot().isFetching, 'the held get')
  people.get = get

  // Answered from the cached rows, so never synced; its first response drops row 1.
  const pinned = await mount(q.people.where({ id: { $in: [1, 2] }, teamId: 2 }).all())
  people.data[1] = { id: 1, name: 'a', status: 'active', teamId: 3 }
  pinned.refetch()
  await waitFor(() => !pinned.getSnapshot().isFetching, 'the ids list')
  release()
  await waitFor(
    () => (person.getSnapshot().data as Person | null)?.teamId === 3,
    'the get to follow the server',
  )
  t.pass()
})
