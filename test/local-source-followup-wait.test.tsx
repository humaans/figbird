// A read waiting for a list is released while the list backs off between retries,
import test from 'ava'
import { EventEmitter } from 'node:events'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib'
import { mockFeathers, waitFor, type TestItem } from './helpers'

interface Person extends TestItem {
  id: number
  name: string
  status: string
}
const schema = createSchema({ services: { people: service<{ item: Person }>() } })
const { q } = createHooks(schema)
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

test('a get is not held back by a retrying list that has a follow-up queued', async t => {
  const feathers = mockFeathers(
    { people: { data: { 3: { id: 3, name: 'Alan', status: 'active' } } } },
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
    retry: 3,
    retryDelay: 150,
  })
  t.teardown(() => figbird.dispose())
  const people = feathers.service('people')
  const list = figbird.query(q.people.where({ status: 'active' }).all())
  t.teardown(list.subscribe(() => {}))
  await waitFor(() => list.getSnapshot().status === 'success', 'list')
  const detail = figbird.query(q.people.get(3))
  t.teardown(detail.subscribe(() => {}))
  await sleep(10)

  people.data[3] = { id: 3, name: 'Alan T.', status: 'active' }
  people.find = async () => {
    await sleep(10)
    throw new Error('timeout')
  }
  io.emit('reconnect')
  await sleep(2)
  io.emit('reconnect') // the list's refetch gets a follow-up
  await sleep(120)
  t.true(list.getSnapshot().isFetching, 'the list is still retrying')
  t.is((detail.getSnapshot().data as { name: string }).name, 'Alan T.', 'the get asked the server')
})
