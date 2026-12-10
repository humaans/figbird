import test from 'ava'
import { EventEmitter } from 'node:events'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib'
import { flushTasks } from './clock.js'
import { mockFeathers, waitFor, type TestItem } from './helpers'

interface Person extends TestItem {
  id: number
  name: string
  status: string
  teamId: number
}
interface Team extends TestItem {
  id: number
  name: string
}
const schema = createSchema({
  services: {
    people: service<{ item: Person }>(),
    teams: service<{ item: Team }>(),
  },
  relationships: {
    people: ({ one }) => ({
      team: one({ sourceField: 'teamId', destService: 'teams', destField: 'id' }),
    }),
    teams: ({ many }) => ({
      members: many({ sourceField: 'id', destService: 'people', destField: 'teamId' }),
    }),
  },
})
const { q } = createHooks(schema)
const ada: Person = { id: 1, name: 'Ada', status: 'active', teamId: 1 }
const grace: Person = { id: 2, name: 'Grace', status: 'archived', teamId: 1 }
const alan: Person = { id: 3, name: 'Alan', status: 'active', teamId: 2 }

function app(t: { teardown(fn: () => void): void }) {
  const feathers = mockFeathers(
    {
      people: { data: { 1: ada, 2: grace, 3: alan } },
      teams: {
        data: {
          1: { id: 1, name: 'Engines' },
          2: { id: 2, name: 'Compilers' },
          3: { id: 3, name: 'Empty' },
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
  return { figbird, io, people: feathers.service('people'), teams: feathers.service('teams') }
}
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

test('reads answered from a relation leaf follow the server after a reconnect', async t => {
  const { figbird, io, people } = app(t)
  const teams = figbird.query(
    q.teams
      .where({ id: { $in: [1, 2] } })
      .orderBy('id')
      .all()
      .related('members'),
  )
  t.teardown(teams.subscribe(() => {}))
  await waitFor(() => teams.getSnapshot().status === 'success', 'teams')
  await flushTasks()
  const detail = figbird.query(q.people.get(3))
  t.teardown(detail.subscribe(() => {}))
  const narrow = figbird.query(q.people.where({ teamId: 2, status: 'active' }).all())
  t.teardown(narrow.subscribe(() => {}))
  await waitFor(
    () => detail.getSnapshot().status === 'success' && narrow.getSnapshot().status === 'success',
    'reads',
  )
  await wait(20)

  const members = () =>
    ((teams.getSnapshot() as { data?: { members: Person[] }[] }).data ?? []).map(team =>
      team.members.map(m => `${m.id}:${m.name}`),
    )
  // Renamed while disconnected.
  people.data[3] = { ...alan, name: 'Alan T.' }
  io.emit('reconnect')
  await wait(80)
  t.deepEqual(members(), [['1:Ada', '2:Grace'], ['3:Alan T.']])
  t.like(detail.getSnapshot().data, { name: 'Alan T.' })
  t.like((narrow.getSnapshot() as { data?: Person[] }).data, [{ name: 'Alan T.' }])

  // Moved out of the leaf's filter while disconnected.
  people.data[3] = { ...alan, name: 'Alan T.', teamId: 3 }
  io.emit('reconnect')
  await wait(80)
  t.deepEqual(members(), [['1:Ada', '2:Grace'], []])
  t.like(detail.getSnapshot().data, { teamId: 3 })
  t.deepEqual((narrow.getSnapshot() as { data?: Person[] }).data, [])

  // And the same with manual refetches.
  people.data[1] = { ...ada, name: 'Ada L.' }
  figbird.refetch()
  await wait(80)
  t.deepEqual(members(), [['1:Ada L.', '2:Grace'], []])
  const one = figbird.query(q.people.get(1))
  t.teardown(one.subscribe(() => {}))
  await wait(30)
  t.like(one.getSnapshot().data, { name: 'Ada L.' })
})

test('reads created before a relation leaf follow figbird.refetch()', async t => {
  const { figbird, people } = app(t)
  const detail = figbird.query(q.people.get(3))
  t.teardown(detail.subscribe(() => {}))
  await waitFor(() => detail.getSnapshot().status === 'success', 'get')
  const teams = figbird.query(
    q.teams
      .where({ id: { $in: [1, 2] } })
      .orderBy('id')
      .all()
      .related('members'),
  )
  const unsub = teams.subscribe(() => {})
  await waitFor(() => teams.getSnapshot().status === 'success', 'teams')
  await flushTasks()
  unsub()
  await wait(20)

  people.data[3] = { ...alan, name: 'Alan T.' }
  figbird.refetch('people')
  await wait(60)
  t.like(detail.getSnapshot().data, { name: 'Alan T.' })
})
