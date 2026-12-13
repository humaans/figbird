// A fetch that lands while an optimistic write is pending updates the confirmed row
// underneath it, so rejecting the write shows what the server last said.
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

for (const shape of ['filtered list', 'whole service'] as const) {
  test(`a rejected optimistic patch started during a ${shape} refetch shows the fetched row`, async t => {
    const feathers = mockFeathers(
      { people: { data: { 1: { id: 1, name: 'old', status: 'active' } } } },
      { queryAwareFind: true },
    )
    const figbird = new Figbird({ schema, adapter: new FeathersAdapter(feathers), retry: false })
    t.teardown(() => figbird.dispose())
    const people = feathers.service('people')
    const find = people.find.bind(people)
    const held: Array<() => void> = []
    let hold = false
    people.find = async (params: unknown) => {
      const result = await find(params as never)
      if (hold) await new Promise<void>(release => held.push(release))
      return result
    }
    const list = figbird.query(
      (shape === 'whole service'
        ? q.people.all()
        : q.people.where({ status: 'active' }).all()) as never,
    )
    t.teardown(list.subscribe(() => {}))
    await waitFor(() => list.getSnapshot().status === 'success', 'load')
    const name = () => (list.getSnapshot().data as Person[])[0]?.name

    // Someone renames the row with no event; the refetch that sees it arrives late.
    people.data[1] = { id: 1, name: 'renamed', status: 'active', updatedAt: Date.now() + 1000 }
    hold = true
    list.refetch()
    await sleep(5)
    let reject!: (error: Error) => void
    people.patch = () => new Promise((_, r) => (reject = r))
    const patch = figbird.m.people.patch(1, { name: 'optimistic' } as never)
    patch.catch(() => {})
    await sleep(5)
    t.is(name(), 'optimistic')
    held.shift()!()
    await sleep(20)
    t.is(name(), 'optimistic', 'the pending write still shows')

    // Any refetch the rejection asks for stays held: only the confirmed row can answer.
    reject(new Error('rejected'))
    await sleep(20)
    t.is(name(), 'renamed')
  })
}
