// A complete-set refetch that steps over a row with a pending optimistic write must
// look that row up before treating it as removed.
import test from 'ava'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib'
import { mockFeathers, waitFor, type TestItem } from './helpers'

interface Person extends TestItem {
  id: number
  name: string
}
const schema = createSchema({ services: { people: service<{ item: Person }>() } })
const { q } = createHooks(schema)
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

function app(t: { teardown(fn: () => void): void }) {
  const feathers = mockFeathers(
    {
      people: {
        data: { 1: { id: 1, name: 'a' }, 2: { id: 2, name: 'b' }, 3: { id: 3, name: 'c' } },
      },
    },
    { queryAwareFind: true },
  )
  const figbird = new Figbird({ schema, adapter: new FeathersAdapter(feathers), retry: false })
  t.teardown(() => figbird.dispose())
  const people = feathers.service('people')
  const find = people.find.bind(people)
  const walk = { skips: new Set<number>() }
  // A page walk that steps over rows; lookups by id still find them.
  people.find = (async (params: { query?: Record<string, unknown> }) => {
    const result = await find(params as never)
    if (params?.query?.id !== undefined || walk.skips.size === 0) return result
    return { ...result, data: result.data.filter(person => !walk.skips.has(person.id as number)) }
  }) as typeof people.find
  return { figbird, people, walk }
}
const ids = (ref: { getSnapshot(): { data?: unknown } }) =>
  ((ref.getSnapshot().data ?? []) as Person[]).map(person => person.id).sort((a, b) => a - b)

test('a rejected optimistic remove restores a row the refetch stepped over', async t => {
  const { figbird, people, walk } = app(t)
  const all = figbird.query(q.people.all() as never)
  t.teardown(all.subscribe(() => {}))
  await waitFor(() => all.getSnapshot().status === 'success', 'load')

  let reject!: (error: Error) => void
  people.remove = () => new Promise((_, r) => (reject = r))
  const remove = figbird.m.people.remove(3)
  remove.catch(() => {})
  await sleep(5)
  t.deepEqual(ids(all), [1, 2])

  walk.skips.add(3)
  all.refetch()
  await sleep(40)
  // The walk keeps skipping, so only the lookup by id can have kept the row.
  reject(new Error('rejected'))
  await sleep(40)
  t.deepEqual(ids(all), [1, 2, 3])
})

test('an optimistically patched row the refetch stepped over keeps its confirmed copy', async t => {
  const { figbird, people, walk } = app(t)
  const all = figbird.query(q.people.all() as never)
  t.teardown(all.subscribe(() => {}))
  await waitFor(() => all.getSnapshot().status === 'success', 'load')

  let reject!: (error: Error) => void
  people.patch = () => new Promise((_, r) => (reject = r))
  const patch = figbird.m.people.patch(3, { name: 'optimistic' } as never)
  patch.catch(() => {})
  await sleep(5)

  walk.skips.add(3)
  all.refetch()
  await sleep(40)
  reject(new Error('rejected'))
  await sleep(40)
  t.deepEqual(ids(all), [1, 2, 3])
  t.is((all.getSnapshot().data as Person[]).find(person => person.id === 3)?.name, 'c')
})
