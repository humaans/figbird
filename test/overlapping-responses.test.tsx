// A response sent before another one that has already landed must not put its
// older copy of a row back, even when rows carry no version to compare.
import test from 'ava'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib'
import { mockFeathers, waitFor, type TestItem } from './helpers'

interface Person extends TestItem {
  id: number
  name: string
  teamId: number
}
const schema = createSchema({ services: { people: service<{ item: Person }>() } })
const { q } = createHooks(schema)
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

test('a slow list response and a later get each keep their own row until the event', async t => {
  const feathers = mockFeathers(
    {
      people: {
        data: { 1: { id: 1, name: 'one', teamId: 2 }, 2: { id: 2, name: 'two', teamId: 2 } },
      },
    },
    { queryAwareFind: true },
  )
  const figbird = new Figbird({ schema, adapter: new FeathersAdapter(feathers), retry: false })
  t.teardown(() => figbird.dispose())
  const people = feathers.service('people')
  const find = people.find.bind(people)
  let finds = 0
  let release!: () => void
  people.find = async (params: unknown) => {
    finds++
    const result = await find(params as never)
    // Only the first response is slow: it read the rows before the change below.
    if (finds === 1) await new Promise<void>(resolve => (release = resolve))
    return result
  }

  const list = figbird.query(q.people.where({ teamId: 2 } as never).limit(5) as never)
  t.teardown(list.subscribe(() => {}))
  await sleep(10)

  // The row moves team with no event, and a get sent afterwards sees the move.
  people.data[1] = { id: 1, name: 'one', teamId: 1 }
  const one = figbird.query(q.people.get(1) as never)
  t.teardown(one.subscribe(() => {}))
  await waitFor(() => one.getSnapshot().status === 'success', 'get')
  t.is((one.getSnapshot().data as Person).teamId, 1)

  release()
  await waitFor(() => list.getSnapshot().status === 'success', 'list')
  t.is((one.getSnapshot().data as Person).teamId, 1, 'the get keeps the newer row')
  people.emit('patched', people.data[1])
  await sleep(300)
  t.is((one.getSnapshot().data as Person).teamId, 1, 'the get keeps the newer row')
  t.deepEqual(
    (list.getSnapshot().data as Person[]).map(person => person.id),
    [2],
    'the event took the row off the list',
  )
})
