// A filter can name a parameter that is not a field of the rows: only the server
// knows which rows it selects. Such a list keeps exactly the rows the server gave it.
import test from 'ava'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib'
import { mockFeathers, waitFor, type TestItem } from './helpers'

interface Option extends TestItem {
  id: string
  value: string
  label: string
}
const schema = createSchema({ services: { options: service<{ item: Option }>() } })
const { q } = createHooks(schema)
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

interface Readable {
  subscribe(fn: () => void): () => void
  getSnapshot(): { status: string; data?: unknown }
}
const values = (ref: Readable) => ((ref.getSnapshot().data ?? []) as Option[]).map(o => o.value)

function app(t: { teardown(fn: () => void): void }) {
  const feathers = mockFeathers({ options: { data: {} } })
  const options = feathers.service('options')
  const log: string[] = []
  options.find = (async (params: { query: Record<string, unknown> }) => {
    const fieldId = String(params.query.fieldId)
    log.push(fieldId)
    return {
      data: [{ id: `option/${fieldId}`, value: fieldId, label: 'Duplicate' }],
      total: 1,
      skip: 0,
      limit: 1,
    }
  }) as never
  const figbird = new Figbird({ schema, adapter: new FeathersAdapter(feathers), retry: false })
  t.teardown(() => figbird.dispose())
  const list = (fieldId: string, sorted = false) => {
    const where = q.options.where({ fieldId, includeSuggestions: true } as never)
    const ref = figbird.query(sorted ? where.orderBy('label').all() : where.all())
    t.teardown(ref.subscribe(() => {}))
    return ref
  }
  const loaded = (...refs: Readable[]) =>
    waitFor(() => refs.every(ref => ref.getSnapshot().status === 'success'), 'the lists to load')
  return { feathers, list, loaded, log }
}

test('lists whose filter only the server can evaluate keep their own rows side by side', async t => {
  const { list, loaded } = app(t)
  const one = list('one')
  const two = list('two')
  await loaded(one, two)
  await sleep(30)
  t.deepEqual(values(one), ['one'])
  t.deepEqual(values(two), ['two'])
})

test('a list whose filter only the server can evaluate does not answer other reads', async t => {
  const { list, loaded, log } = app(t)
  const one = list('one')
  await loaded(one)
  const twin = list('one', true)
  await loaded(twin)
  await sleep(30)
  t.deepEqual(values(one), ['one'])
  t.deepEqual(values(twin), ['one'])
  t.deepEqual(log, ['one', 'one'], 'the twin asked the server itself')
})

test('an event for a row of a server-filtered list refetches the list and keeps the row', async t => {
  const { feathers, list, loaded, log } = app(t)
  const a = list('a')
  await loaded(a)
  t.deepEqual(values(a), ['a'])

  feathers.service('options').emit('patched', { id: 'option/a', value: 'a', label: 'Renamed' })
  await sleep(250)
  t.deepEqual(values(a), ['a'], 'the row the server returned stays')
  t.deepEqual(log, ['a', 'a'], 'only the server can say what the list holds now')
})

test('when the server contradicts a filter, every list sharing it asks again', async t => {
  const { feathers, list, loaded } = app(t)
  // Empty answers contradict nothing, so both lists start out trusting the filter.
  const find = feathers.service('options').find
  feathers.service('options').find = (async () => ({
    data: [],
    total: 0,
    skip: 0,
    limit: 0,
  })) as never
  const a = list('a')
  const twin = list('a', true)
  await loaded(a, twin)
  t.deepEqual(values(a), [])
  t.deepEqual(values(twin), [])

  feathers.service('options').find = find
  await a.refetch()
  await waitFor(() => values(twin).length === 1, 'the twin to ask the server too')
  t.deepEqual(values(a), ['a'])
  t.deepEqual(values(twin), ['a'])
})
