// A rejected optimistic write must not leave its row in a list the server last
// answered without it.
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
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

for (const holder of ['a held get', 'no other query'] as const) {
  test(`a rejected patch of a row a list dropped does not put it back (${holder})`, async t => {
    const feathers = mockFeathers(
      {
        people: {
          data: {
            1: { id: 1, name: 'one', status: 'active' },
            2: { id: 2, name: 'two', status: 'active' },
          },
        },
      },
      { queryAwareFind: true },
    )
    const figbird = new Figbird({ schema, adapter: new FeathersAdapter(feathers), retry: false })
    t.teardown(() => figbird.dispose())
    const people = feathers.service('people')
    const list = figbird.query(q.people.where({ status: 'active' }).all() as never)
    t.teardown(list.subscribe(() => {}))
    const ids = () => ((list.getSnapshot().data ?? []) as Person[]).map(person => person.id)
    await waitFor(() => list.getSnapshot().status === 'success', 'load')

    if (holder === 'a held get') {
      const one = figbird.query(q.people.get(1) as never)
      t.teardown(one.subscribe(() => {}))
      await waitFor(() => one.getSnapshot().status === 'success', 'get')
      // The get's own refetch never answers, so the cached row stays as it was.
      people.get = () => new Promise(() => {})
    }

    // The row leaves the filter with no event, and the list learns it by refetching.
    people.data[1] = { id: 1, name: 'one', status: 'inactive', updatedAt: Date.now() + 1000 }
    list.refetch()
    await waitFor(() => ids().length === 1, 'refetch')
    t.deepEqual(ids(), [2])

    let reject!: (error: Error) => void
    people.patch = () => new Promise((_, r) => (reject = r))
    const patch = figbird.m.people.patch(1, { name: 'optimistic' } as never)
    patch.catch(() => {})
    await sleep(10)
    reject(new Error('rejected'))
    await sleep(50)
    t.deepEqual(ids(), [2])
  })
}
