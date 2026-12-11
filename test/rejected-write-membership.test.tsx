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

test('a read answered from an unmounted list asks the server about a row it took on no evidence', async t => {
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
  const unmountList = list.subscribe(() => {})
  await waitFor(() => list.getSnapshot().status === 'success', 'load')
  const one = figbird.query(q.people.get(1) as never)
  t.teardown(one.subscribe(() => {}))
  await waitFor(() => one.getSnapshot().status === 'success', 'get')
  people.get = () => new Promise(() => {})

  // The row leaves the filter with no event; the list learns it, the cached row does not.
  people.data[1] = { id: 1, name: 'one', status: 'inactive', updatedAt: Date.now() + 1000 }
  list.refetch()
  await waitFor(() => (list.getSnapshot().data as Person[]).length === 1, 'refetch')

  // A page of the same filter is answered from the list, which then unmounts.
  const page = figbird.query(q.people.where({ status: 'active' }).orderBy('name').limit(5) as never)
  t.teardown(page.subscribe(() => {}))
  const ids = () => ((page.getSnapshot().data ?? []) as Person[]).map(person => person.id)
  await waitFor(() => page.getSnapshot().status === 'success', 'page')
  t.deepEqual(ids(), [2])
  const finds = people.counts.find
  unmountList()

  let reject!: (error: Error) => void
  people.patch = () => new Promise((_, r) => (reject = r))
  const patch = figbird.m.people.patch(1, { name: 'optimistic' } as never)
  patch.catch(() => {})
  await sleep(10)
  reject(new Error('rejected'))
  await sleep(100)
  t.deepEqual(ids(), [2])
  t.true(people.counts.find > finds, 'the page asked the server')
})
