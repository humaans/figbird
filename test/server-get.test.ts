import test from 'ava'
import { FeathersAdapter, Figbird, createSchema, service } from '../lib'
import { mockFeathers, waitFor, type TestItem } from './helpers'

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

function createApp() {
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
    eventBatchInterval: 0,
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

test('a server get refetches on a realtime update instead of failing its params locally', async t => {
  const { figbird, people } = createApp()
  const query = figbird.query(figbird.q.people.get(1).where(serverParams).server())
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
  const query = figbird.query(figbird.q.people.get(1).where(serverParams).server())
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

test('a server get reports an error once its row is removed', async t => {
  const { figbird, people } = createApp()
  const query = figbird.query(figbird.q.people.get(1).where(serverParams).server())
  t.teardown(query.subscribe(() => {}))
  await waitFor(() => query.getSnapshot().status === 'success', 'server get')

  delete people.data[1]
  people.emit('removed', person)
  await waitFor(() => query.getSnapshot().error !== null, 'removal')

  t.like(query.getSnapshot(), {
    isFetching: false,
    error: { message: 'Item with id 1 not found' },
  })
})

test('a get without server still matches its params locally', async t => {
  const { figbird, people } = createApp()
  const query = figbird.query(figbird.q.people.get(1).where({ status: 'active' }))
  t.teardown(query.subscribe(() => {}))
  await waitFor(() => query.getSnapshot().status === 'success', 'local get')

  people.emit('patched', { ...person, status: 'offboarded' })
  await waitFor(() => query.getSnapshot().error !== null, 'local removal')

  t.is(query.getSnapshot().error?.name, 'ItemRemovedError')
})
