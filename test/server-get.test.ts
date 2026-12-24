import test from 'ava'
import { FeathersAdapter, Figbird, createSchema, service } from '../lib'
import { mockFeathers, waitFor, type TestItem } from './helpers'
import { deferred } from './mutation-test-helpers'
import { flushTasks, TestClock } from './clock.js'

interface Person extends TestItem {
  id: number
  name: string
  status: string
  reports?: number
}

const schema = createSchema({
  services: {
    people: service<{ item: Person }>(),
  },
})

const person: Person = { id: 1, name: 'Ada', status: 'active' }

function createApp(eventBatchInterval = 0, clock?: TestClock) {
  const feathers = mockFeathers({ people: { data: { 1: person } } })
  const people = feathers.service('people')
  const get = people.get.bind(people)
  // `status: 'all'` and `include` are endpoint params, not fields of the row.
  people.get = async (id: string | number, params?: { query?: Record<string, unknown> }) => {
    const item = await get(id, params)
    return includes(params, 'reports') ? { ...item, reports: 2 } : item
  }
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    eventBatchInterval,
    ...(clock ? { clock } : {}),
    reconcileCooldown: 0,
    retry: false,
  })
  return { figbird, people }
}

function includes(params: { query?: Record<string, unknown> } | undefined, name: string): boolean {
  const include = params?.query?.include
  return Array.isArray(include) && include.includes(name)
}

const serverParams = { status: 'all', include: ['reports'] }

for (const echo of [true, false]) {
  test(`a rejected duplicate batch create cannot delete a projected row (realtime confirmation ${echo})`, async t => {
    const { figbird, people } = createApp()
    t.teardown(() => figbird.dispose())
    let offline = false
    const find = people.find.bind(people)
    people.find = async params => {
      if (offline) throw new Error('offline')
      return find(params)
    }
    const list = figbird.query(figbird.q.people.where({ $select: ['id', 'name', 'status'] }))
    t.teardown(list.subscribe(() => {}))
    await list.suspensePromise()
    const gate = deferred<Person[]>()
    Object.assign(people, { create: () => gate.promise })
    const write = figbird.m.people.create([{ id: 1, name: 'draft' }])
    await flushTasks()
    if (echo) {
      people.emit('created', person)
      await flushTasks()
    }
    offline = true
    gate.reject(Object.assign(new Error('duplicate'), { code: 409 }))
    await t.throwsAsync(write, { message: 'duplicate' })
    await flushTasks()
    t.deepEqual(list.getSnapshot().data, [person])
    t.is(list.rootMetadata().total, 1)
    if (echo) t.deepEqual(figbird.getState().get('people')?.entities.get('1'), person)
  })
}

test('a projected patch and its deferred reconciliation share one refresh', async t => {
  const { figbird, people } = createApp()
  t.teardown(() => figbird.dispose())
  const detail = figbird.query(figbird.q.people.get(1))
  const list = figbird.query(figbird.q.people.server())
  t.teardown(detail.subscribe(() => {}))
  t.teardown(list.subscribe(() => {}))
  await flushTasks()
  const changed = { ...person, name: 'Grace' }
  people.patch = async () => {
    people.data[1] = changed
    return changed
  }
  let finds = 0
  const find = people.find.bind(people)
  people.find = async params => {
    if (++finds > 1) throw new Error('duplicate refresh')
    return find(params)
  }
  await figbird.m.people.patch(
    1,
    { name: 'Grace' },
    { params: { query: { $select: ['id', 'name'] } } },
  )
  await flushTasks()
  t.is(finds, 1)
  t.deepEqual(list.getSnapshot().data, [changed])
  t.is(list.getSnapshot().error, null)
})

test('a failed optimistic patch cannot mask a removal from a server list', async t => {
  const { figbird, people } = createApp()
  t.teardown(() => figbird.dispose())
  const list = figbird.query(figbird.q.people.server())
  t.teardown(list.subscribe(() => {}))
  await list.suspensePromise()
  t.deepEqual(list.getSnapshot().data, [person])
  const gate = deferred<Person>()
  people.patch = () => gate.promise
  const write = figbird.m.people.patch(1, { name: 'Grace' })
  await flushTasks()
  delete people.data[1]
  people.emit('removed', person)
  gate.reject(Object.assign(new Error('gone'), { code: 404 }))
  await t.throwsAsync(write, { message: 'gone' })
  await flushTasks()
  t.deepEqual(list.getSnapshot().data, [])
})

for (const mode of ['optimistic', 'confirmed'] as const) {
  test(`${mode} patch without a response body refreshes a server list`, async t => {
    const { figbird, people } = createApp()
    t.teardown(() => figbird.dispose())
    const list = figbird.query(figbird.q.people.server())
    t.teardown(list.subscribe(() => {}))
    await list.suspensePromise()
    t.deepEqual(list.getSnapshot().data, [person])
    Object.assign(people, {
      patch: async () => {
        people.data[1] = { ...person, name: 'Grace' }
      },
    })
    const mutations = mode === 'confirmed' ? figbird.m.people.confirmed : figbird.m.people
    await mutations.patch(1, { name: 'Grace' })
    await flushTasks()
    t.deepEqual(list.getSnapshot().data, [{ ...person, name: 'Grace' }])
  })

  test(`${mode} removal without a response body refreshes a server list`, async t => {
    const { figbird, people } = createApp()
    t.teardown(() => figbird.dispose())
    const list = figbird.query(figbird.q.people.server())
    t.teardown(list.subscribe(() => {}))
    await list.suspensePromise()
    t.deepEqual(list.getSnapshot().data, [person])
    Object.assign(people, {
      remove: async () => {
        delete people.data[1]
      },
    })
    const mutations = mode === 'confirmed' ? figbird.m.people.confirmed : figbird.m.people
    await mutations.remove(1)
    await flushTasks()
    t.deepEqual(list.getSnapshot().data, [])
  })
}

test('skipped reads stay idle while a sibling listens for realtime changes', async t => {
  const { figbird, people } = createApp()
  t.teardown(() => figbird.dispose())
  const live = figbird.query(figbird.q.people.get(1))
  t.teardown(live.subscribe(() => {}))
  await live.suspensePromise()
  const skipped = [
    figbird.queryDesc(
      {
        serviceName: 'people',
        method: 'get',
        resourceId: 1,
        params: { query: { status: 'active' } },
      },
      { skip: true },
    ),
    figbird.queryDesc(
      { serviceName: 'people', method: 'find', params: { query: { $select: ['name'] } } },
      { skip: true, fetchPolicy: 'network-only' },
    ),
    figbird.queryDesc(
      { serviceName: 'people', method: 'find' },
      { skip: true, realtime: 'refetch' },
    ),
  ]
  for (const ref of skipped) t.teardown(ref.subscribe(() => {}))
  people.data[1] = { ...person, name: 'Grace' }
  people.emit('patched', people.data[1])
  await flushTasks()
  t.is(live.getSnapshot().data?.name, 'Grace')
  t.like(people.counts, { get: 1, find: 0 })
  for (const ref of skipped) t.like(ref.getSnapshot(), { status: 'loading', isFetching: false })
  for (const query of figbird.inspect().filter(query => query.skipped))
    t.is(query.realtimeStrategy, 'manual')
})

for (const interval of [0, 100]) {
  test(`a cold projected get never shows a response overtaken by a removal (batch ${interval}ms)`, async t => {
    const clock = new TestClock()
    const { figbird, people } = createApp(interval, clock)
    t.teardown(() => figbird.dispose())
    const gate = deferred<Person>()
    let attempts = 0
    people.get = async () => {
      if (++attempts === 1) return gate.promise
      throw Object.assign(new Error('gone'), { code: 404 })
    }
    const ref = figbird.query(figbird.q.people.get(1).where({ $select: ['id', 'name'] }))
    const seen: unknown[] = []
    t.teardown(
      ref.subscribe(state => {
        if (state.data) seen.push(state.data)
      }),
    )
    await flushTasks()
    people.emit('removed', person)
    gate.resolve(person)
    await clock.advance(interval)
    t.is(attempts, 2)
    t.deepEqual(seen, [])
    t.like(ref.getSnapshot(), { data: null, error: { message: 'gone' } })
  })
}

test('a get with request parameters refetches on updates without an explicit server flag', async t => {
  const { figbird, people } = createApp()
  const query = figbird.query(figbird.q.people.get(1).where(serverParams))
  t.teardown(query.subscribe(() => {}))
  await waitFor(() => query.getSnapshot().status === 'success', 'server get')
  t.deepEqual(query.getSnapshot().data, { ...person, reports: 2 })

  const gets = people.counts.get
  const renamed = { ...person, name: 'Ada L.' }
  people.data[1] = renamed
  people.emit('patched', renamed)
  await waitFor(() => people.counts.get > gets, 'refetch after the event')
  await waitFor(() => !query.getSnapshot().isFetching, 'refetch settled')

  t.like(query.getSnapshot(), {
    status: 'success',
    error: null,
    data: { ...renamed, reports: 2 },
  })
})

test('a sibling fetch keeps the values a server get owns', async t => {
  const { figbird } = createApp()
  const query = figbird.query(figbird.q.people.get(1).where(serverParams))
  t.teardown(query.subscribe(() => {}))
  await waitFor(() => query.getSnapshot().status === 'success', 'server get')

  const sibling = figbird.queryDesc(
    { serviceName: 'people', method: 'get', resourceId: 1 },
    { fetchPolicy: 'network-only' },
  )
  t.teardown(sibling.subscribe(() => {}))
  await waitFor(() => sibling.getSnapshot()?.status === 'success', 'sibling get')

  t.like(query.getSnapshot(), {
    status: 'success',
    error: null,
    data: { ...person, reports: 2 },
  })
})

test('a confirmed removal rechecks an ID-less list and a parameterised get even when the optimistic row is already gone', async t => {
  const { figbird, people } = createApp()
  t.teardown(() => figbird.dispose())
  const plain = figbird.query(figbird.q.people.get(1))
  const detail = figbird.query(figbird.q.people.get(1).where(serverParams))
  const list = figbird.query(figbird.q.people.where({ $select: ['name'] }))
  let finds = 0
  people.find = async () => {
    if (++finds > 1) throw new Error('offline')
    return { data: [{ name: 'Ada' }], total: 1, limit: 10, skip: 0 }
  }
  for (const ref of [plain, detail, list]) t.teardown(ref.subscribe(() => {}))
  await flushTasks()
  people.get = async () => {
    throw new Error('gone')
  }
  people.remove = async () => person
  await figbird.m.people.remove(1)
  await flushTasks()
  t.is(detail.getSnapshot().error?.message, 'gone')
  t.is(list.getSnapshot().error?.message, 'offline')
  t.is(finds, 2)
  people.find = async () => ({ data: [], total: 0, limit: 10, skip: 0 })
  list.refetch()
  await flushTasks()
  t.deepEqual(list.getSnapshot().data, [])
})

test('a server get reports an error once its row is removed', async t => {
  const { figbird, people } = createApp()
  const query = figbird.query(figbird.q.people.get(1).where(serverParams))
  t.teardown(query.subscribe(() => {}))
  await waitFor(() => query.getSnapshot().status === 'success', 'server get')

  delete people.data[1]
  people.emit('removed', person)
  await waitFor(() => query.getSnapshot().error !== null, 'removal')
  t.is(query.getSnapshot().error?.message, 'Item 1 has been removed')
  await waitFor(() => !query.getSnapshot().isFetching, 'the check with the server')

  t.like(query.getSnapshot(), {
    status: 'success',
    data: { ...person, reports: 2 },
    isFetching: false,
    error: { message: 'Item with id 1 not found' },
  })
})

test('get parameters are explained consistently without exposing their values', async t => {
  const { figbird } = createApp()
  const builder = figbird.q.people.get(1).where(serverParams)
  t.like(figbird.explain(builder).nodes[0], {
    class: 'server-authoritative',
    reasons: [{ code: 'get-params' }],
  })

  const query = figbird.query(builder)
  t.teardown(query.subscribe(() => {}))
  await waitFor(() => query.getSnapshot().status === 'success', 'server get')

  t.like(figbird.inspect()[0], {
    classification: 'server-authoritative',
    classificationReasons: [{ code: 'get-params' }],
    realtimeStrategy: 'refetch',
  })
})

test('a server get ignores events and invalidations for other rows in its service', async t => {
  const { figbird, people } = createApp()
  const other: Person = { id: 2, name: 'Grace', status: 'active' }
  people.data[2] = other

  const query = figbird.query(figbird.q.people.get(1).where(serverParams))
  t.teardown(query.subscribe(() => {}))
  await waitFor(() => query.getSnapshot().status === 'success', 'server get')

  const afterMount = people.counts.get
  people.emit('patched', { ...other, status: 'offboarded' })
  people.emit('patched', { id: 2 })
  await new Promise(resolve => setTimeout(resolve, 20))
  t.is(people.counts.get, afterMount, 'unrelated row events and invalidations do not refetch')

  // An id-only invalidation for this row's own ID does refetch.
  people.data[1] = { ...person, name: 'Ada Updated' }
  people.emit('patched', { id: 1 })
  await waitFor(() => people.counts.get > afterMount, 'refetch after own invalidation')
  await waitFor(() => !query.getSnapshot().isFetching, 'settled after invalidation')
  t.like(query.getSnapshot(), {
    status: 'success',
    error: null,
    data: { ...person, name: 'Ada Updated', reports: 2 },
  })
})

test('a parameterised response cannot replace the ordinary row for that id', async t => {
  const { figbird } = createApp()
  const plain = figbird.query(figbird.q.people.get(1))
  t.teardown(plain.subscribe(() => {}))
  await plain.suspensePromise()
  const detail = figbird.query(figbird.q.people.get(1).where(serverParams))
  t.teardown(detail.subscribe(() => {}))
  await detail.suspensePromise()
  t.deepEqual(detail.getSnapshot().data, { ...person, reports: 2 })
  t.deepEqual(plain.getSnapshot().data, person)
})

for (const timing of ['before', 'during'] as const) {
  test(`a parameterised get opened ${timing} an edit keeps the server answer after a rejection`, async t => {
    const { figbird, people } = createApp()
    t.teardown(() => figbird.dispose())
    const plain = figbird.query(figbird.q.people.get(1))
    t.teardown(plain.subscribe(() => {}))
    await plain.suspensePromise()
    const computed = { ...person, name: 'Ada (manager)', reports: 2 }
    let reads = 0
    people.get = async () => {
      if (++reads > 1) throw new Error('offline')
      return computed
    }
    const detail = figbird.query(figbird.q.people.get(1).where({ status: 'active' }))
    const open = async () => {
      t.teardown(detail.subscribe(() => {}))
      await detail.suspensePromise()
    }
    if (timing === 'before') await open()
    const gate = deferred<Person>()
    people.patch = () => gate.promise
    const write = figbird.m.people.patch(1, { name: 'Grace' })
    if (timing === 'during') await open()
    await flushTasks()
    const during = detail.getSnapshot().data
    t.is(plain.getSnapshot().data?.name, 'Grace')
    gate.reject(new Error('rejected'))
    await t.throwsAsync(write, { message: 'rejected' })
    await flushTasks()
    t.deepEqual(plain.getSnapshot().data, person)
    t.is(detail.getSnapshot().error, null)
    t.deepEqual(detail.getSnapshot().data, computed)
    t.deepEqual(during, computed)
  })
}

test('a parameterised get waits for the server to confirm edited fields', async t => {
  const { figbird, people } = createApp()
  t.teardown(() => figbird.dispose())
  const plain = figbird.query(figbird.q.people.get(1))
  t.teardown(plain.subscribe(() => {}))
  await plain.suspensePromise()
  const gate = deferred<Person>()
  people.patch = () => gate.promise
  const write = figbird.m.people.patch(1, { name: 'Grace' })
  await flushTasks()
  const get = people.get.bind(people)
  people.get = async (id, params) => ({ ...(await get(id, params)), status: 'computed' })
  const detail = figbird.query(figbird.q.people.get(1).where(serverParams))
  t.teardown(detail.subscribe(() => {}))
  await detail.suspensePromise()
  const during = detail.getSnapshot().data
  people.data[1] = { ...person, name: 'Grace H.' }
  gate.resolve({ ...person, name: 'Grace H.' })
  await write
  await flushTasks()
  t.deepEqual(during, { ...person, status: 'computed', reports: 2 })
  t.deepEqual(detail.getSnapshot().data, {
    ...person,
    name: 'Grace H.',
    status: 'computed',
    reports: 2,
  })
  t.deepEqual(plain.getSnapshot().data, { ...person, name: 'Grace H.' })
})

test('descriptor gets treat query parameters as server inputs even when a field matches', async t => {
  const { figbird, people } = createApp()
  const query = figbird.queryDesc({
    serviceName: 'people',
    method: 'get',
    resourceId: 1,
    params: { query: { status: 'active' } },
  })
  t.teardown(query.subscribe(() => {}))
  await waitFor(() => query.getSnapshot()?.status === 'success', 'first get')
  const updated = { ...person, status: 'offboarded' }
  people.data[1] = updated
  people.emit('patched', updated)
  await waitFor(() => people.counts.get === 2 && !query.getSnapshot()?.isFetching, 'second get')
  t.like(query.getSnapshot(), { status: 'success', error: null, data: updated })
})

test('empty parameters keep get local and explicit server still forces a plain get to refetch', async t => {
  const { figbird } = createApp()
  const get = figbird.q.people.get(1)
  t.is(figbird.explain(get.where({})).nodes[0]?.realtime, 'merge')
  t.is(figbird.explain(get.where({ token: undefined })).nodes[0]?.realtime, 'merge')
  t.is(figbird.explain(get.where({ token: null })).nodes[0]?.realtime, 'refetch')
  t.is(figbird.explain(get.where({ token: 'abc' }).snapshot()).nodes[0]?.realtime, 'manual')
  t.deepEqual(figbird.explain(get.server()).nodes[0]?.reasons, [
    { code: 'server-flag', detail: '.server()' },
  ])
})
