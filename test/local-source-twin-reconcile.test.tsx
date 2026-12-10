// A list's trailing reconcile (owed after journal events were replayed over its
// response) must reach the server, not be answered by a twin list that was just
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

for (const twin of [true, false]) {
  test(`a list keeps a row its last server answer held, after an older sibling response was replayed over it (${twin ? 'with' : 'without'} a twin list)`, async t => {
    const feathers = mockFeathers(
      {
        people: {
          data: {
            1: { id: 1, name: 'a', status: 'active', teamId: 1 },
            6: { id: 6, name: 'f', status: 'invited', teamId: 3 },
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
    // Responses are computed when asked and delivered when released.
    const held: Array<{ team: boolean; release: () => void }> = []
    let hold = false
    people.find = async (params: { query?: Record<string, unknown> }) => {
      const result = await find(params as never)
      if (hold) {
        await new Promise<void>(release =>
          held.push({ team: params?.query?.teamId !== undefined, release }),
        )
      }
      return result
    }
    const release = async (team: boolean) => {
      const index = held.findIndex(entry => entry.team === team)
      t.true(index >= 0, `a ${team ? 'team' : 'status'} response is out`)
      held.splice(index, 1)[0]!.release()
      await sleep(10)
    }
    const mount = async (query: unknown) => {
      const ref = figbird.query(query as Parameters<typeof figbird.query>[0])
      t.teardown(ref.subscribe(() => {}))
      await waitFor(() => ref.getSnapshot().status === 'success', 'load')
      return ref
    }
    const ids = (ref: { getSnapshot(): { data?: unknown } }) =>
      ((ref.getSnapshot().data ?? []) as Person[]).map(person => person.id).sort()

    const wide = await mount(
      q.people
        .where({ status: { $in: ['archived', 'active'] } })
        .orderBy('name')
        .all(),
    )
    if (twin) await mount(q.people.where({ status: { $in: ['active', 'archived'] } }).all())
    const team = await mount(q.people.where({ teamId: { $in: [2, 3] } }).all())
    await sleep(10)
    t.deepEqual(ids(wide), [1])
    t.deepEqual(ids(team), [6])

    // Missed while disconnected: the row changes team. Both lists ask again.
    hold = true
    people.data[6] = { ...(people.data[6] as Person), teamId: 2 }
    io.emit('reconnect')
    await sleep(10)
    // Missed again: the row joins the wide list's filter. Both get a follow-up.
    people.data[6] = { ...(people.data[6] as Person), status: 'active' }
    io.emit('reconnect')
    await sleep(10)

    await release(false) // the wide list's older answer; its follow-up goes out
    await release(true) // the team list's older answer lands during that follow-up
    await release(false) // the wide list's follow-up: row 6 is active
    hold = false
    while (held.length) held.shift()!.release()
    await sleep(80)

    t.false(wide.getSnapshot().isFetching)
    t.deepEqual(ids(team), [6])
    t.deepEqual(ids(wide), [1, 6], 'the wide list holds the row the server last answered with')
  })
}
