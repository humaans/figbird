// Two lists with the same filter, one refetching (and bringing a missed change) while a
// created event arrives. The row the event created must stay in both.
import test from 'ava'
import { EventEmitter } from 'node:events'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib'
import { mockFeathers, waitFor, waitForEmissions, type TestItem } from './helpers'

interface Person extends TestItem {
  id: number
  name: string
  status: string
}
const schema = createSchema({ services: { people: service<{ item: Person }>() } })
const { q } = createHooks(schema)
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

interface Readable {
  subscribe(fn: () => void): () => void
  getSnapshot(): { status: string; data?: unknown; isFetching: boolean; error?: unknown }
}
const ids = (ref: Readable) =>
  ((ref.getSnapshot().data ?? []) as Person[]).map(person => person.id).sort()

const builds = {
  plain: () => q.people.where({ status: 'active' }).all(),
  in: () => q.people.where({ status: { $in: ['active'] } }).all(),
  byName: () => q.people.where({ status: 'active' }).orderBy('name').all(),
  root: () => q.people.all(),
  rootByName: () => q.people.orderBy('name').all(),
}
for (const cooldown of [0, 12]) {
  for (const [first, second] of [
    ['plain', 'in'],
    ['in', 'plain'],
    ['plain', 'byName'],
    ['byName', 'plain'],
    ['root', 'rootByName'],
    ['rootByName', 'root'],
  ] as const) {
    for (const trigger of ['reconnect', 'refetch(service)'] as const) {
      test(`twin lists keep a row created while one refetches (${first} then ${second}, ${trigger}, cooldown ${cooldown})`, async t => {
        const feathers = mockFeathers(
          { people: { data: { 1: { id: 1, name: 'a', status: 'active' } } } },
          { queryAwareFind: true },
        )
        const io = new EventEmitter()
        ;(feathers as unknown as { io: EventEmitter }).io = io
        const figbird = new Figbird({
          schema,
          adapter: new FeathersAdapter(feathers),
          eventBatchInterval: 0,
          reconcileCooldown: cooldown,
          reconnectJitter: 0,
          retry: false,
        })
        t.teardown(() => figbird.dispose())
        const people = feathers.service('people')
        const find = people.find.bind(people)
        let slow = 0
        people.find = async (params: never) => {
          const result = await find(params)
          if (slow) await sleep(slow)
          return result
        }
        const a = figbird.query(builds[first]())
        t.teardown(a.subscribe(() => {}))
        await waitFor(() => a.getSnapshot().status === 'success', 'first')
        const b = figbird.query(builds[second]())
        t.teardown(b.subscribe(() => {}))
        await waitFor(() => b.getSnapshot().status === 'success', 'second')
        await sleep(30)

        // Missed while disconnected: the refetch brings a change of its own.
        people.data[1] = { id: 1, name: 'a2', status: 'active' }
        slow = 25
        if (trigger === 'reconnect') io.emit('reconnect')
        else figbird.refetch('people')
        await sleep(5)
        // Created after the refetch's response was computed; the event arrives in flight.
        await people.create({ id: 2, name: 'b', status: 'active' })
        await waitForEmissions()
        await sleep(150)
        t.false(a.getSnapshot().isFetching || b.getSnapshot().isFetching)
        t.deepEqual(ids(a), [1, 2], 'the first list')
        t.deepEqual(ids(b), [1, 2], 'the second list')
      })
    }
  }
}
