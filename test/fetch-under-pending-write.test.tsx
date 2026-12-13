// A refetch that brings a row into a list while a write to that row is pending
// places the row by what the server just said, with the pending change on top.
import test from 'ava'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib'
import { mockFeathers, waitFor, type TestItem } from './helpers'

interface Person extends TestItem {
  id: number
  name: string
  status: string
}
const schema = createSchema({ services: { people: service<{ item: Person }>() } })
const { q } = createHooks(schema)

test('a refetch adds a row whose pending write does not touch the filtered field', async t => {
  const feathers = mockFeathers(
    { people: { data: { 1: { id: 1, name: 'one', status: 'open' } } } },
    { queryAwareFind: true },
  )
  const figbird = new Figbird({ schema, adapter: new FeathersAdapter(feathers), retry: false })
  t.teardown(() => figbird.dispose())
  const people = feathers.service('people')
  const one = figbird.query(q.people.get(1) as never)
  t.teardown(one.subscribe(() => {}))
  const archived = figbird.query(q.people.where({ status: 'archived' }).all() as never)
  t.teardown(archived.subscribe(() => {}))
  const rows = () => (archived.getSnapshot().data ?? []) as Person[]
  await waitFor(
    () => one.getSnapshot().status === 'success' && archived.getSnapshot().status === 'success',
    'load',
  )
  t.deepEqual(rows(), [])

  // A patch of the name is held; meanwhile the server archives the row unannounced.
  let release!: () => void
  people.patch = (() =>
    new Promise(resolve => {
      release = () => resolve({ id: 1, name: 'renamed', status: 'archived' })
    })) as never
  const patching = figbird.m.people.patch(1, { name: 'renamed' })
  people.data = { 1: { id: 1, name: 'one', status: 'archived' } }
  archived.refetch()
  await waitFor(() => !archived.getSnapshot().isFetching && people.counts.find === 2, 'refetch')
  t.deepEqual(
    rows().map(person => [person.id, person.name]),
    [[1, 'renamed']],
  )

  release()
  await patching
})
