import test from 'ava'
import { createSchema, service } from '../lib'
import { flushTasks } from './clock.js'
import { createTestApp } from './helpers.js'

type Person = { id: number; name: string; status: 'active' | 'offboarded' }
const person: Person = { id: 1, name: 'Ada', status: 'active' }
const api = service.from<{
  'api/people': { item: Person; query: { status?: Person['status'] | 'all' } }
}>()
const schema = createSchema({
  services: {
    people: api('api/people').operators({
      status: 'server',
      include: 'server',
      $startsWith:
        (prefix, { serviceName }) =>
        row =>
          serviceName === 'api/people' && row.name.startsWith(String(prefix)),
    }),
    other: service<{ item: Person }>(),
    teams: service<{ item: { id: number; leadId: number } }>().server().at('api/teams'),
  },
  relationships: {
    teams: ({ one }) => ({
      lead: one({ sourceField: 'leadId', destService: 'people', destField: 'id' }),
    }),
  },
})

function fixture() {
  const { figbird, feathers } = createTestApp(
    schema,
    {
      'api/people': { data: {} },
      'api/teams': { data: { 1: { id: 1, leadId: 1 } } },
    },
    {
      operators: {
        status: () => () => false,
        $startsWith: () => () => false,
      },
    },
  )
  return { figbird, people: feathers.service('api/people'), teams: feathers.service('api/teams') }
}

test('a declared server operator protects empty lists, pages and counts from the first event', async t => {
  const { figbird, people } = fixture()
  t.teardown(() => figbird.dispose())
  const find = figbird.q.people.where({ status: 'all' })
  const refs = [find, find.all(), find.limit(2), find.limit(0)].map(b => figbird.query(b))
  const snapshot = figbird.query(find.snapshot())
  for (const ref of [...refs, snapshot]) t.teardown(ref.subscribe(() => {}))
  await flushTasks()
  const calls = people.counts.find
  people.data[1] = person
  people.emit('created', person)
  await flushTasks()
  t.is(people.counts.find, calls + refs.length)
  for (const ref of refs.slice(0, 3)) t.deepEqual(ref.getSnapshot().data, [person])
  t.is(refs[3]!.rootMetadata().total, 1)
  t.deepEqual(snapshot.getSnapshot().data, [])
  t.true(
    figbird
      .inspect()
      .every(q =>
        q.classificationReasons?.some(
          r => r.code === 'server-only-operator' && r.detail === 'status',
        ),
      ),
  )
})

test('server-only find results cannot overwrite an ordinary get', async t => {
  const { figbird, people } = fixture()
  t.teardown(() => figbird.dispose())
  people.data[1] = person
  const plain = figbird.query(figbird.q.people.get(1))
  t.teardown(plain.subscribe(() => {}))
  await plain.suspensePromise()
  const computed = { ...person, name: 'computed Ada', reports: 2 }
  people.data[1] = computed
  const list = figbird.query(figbird.q.people.where({ include: ['reports'] }))
  t.teardown(list.subscribe(() => {}))
  await list.suspensePromise()
  t.deepEqual(list.getSnapshot().data, [computed])
  t.deepEqual(plain.getSnapshot().data, person)
})

test('a server-computed .all() cannot remove ordinary rows or fill holes from a plain lookup', async t => {
  const { figbird, people } = fixture()
  t.teardown(() => figbird.dispose())
  people.data[1] = person
  const plain = figbird.query(figbird.q.people.get(1))
  t.teardown(plain.subscribe(() => {}))
  await plain.suspensePromise()
  const list = figbird.query(figbird.q.people.server().all())
  t.teardown(list.subscribe(() => {}))
  await list.suspensePromise()
  t.deepEqual(list.getSnapshot().data, [person])
  delete people.data[1]
  await list.refetch()
  await flushTasks()
  t.deepEqual(list.getSnapshot().data, [])
  t.deepEqual(plain.getSnapshot().data, person)
  t.is(people.counts.find, 2)
})

test('a network-only find still refetches a declared server key on events', async t => {
  const { figbird, people } = fixture()
  t.teardown(() => figbird.dispose())
  const ref = figbird.queryDesc(
    { serviceName: 'api/people', method: 'find', params: { query: { status: 'all' } } },
    { fetchPolicy: 'network-only' },
  )
  t.teardown(ref.subscribe(() => {}))
  await flushTasks()
  t.is(figbird.inspect()[0]?.realtimeStrategy, 'refetch')
  t.deepEqual(ref.getSnapshot()?.data, [])
  people.data[1] = person
  people.emit('created', person)
  await flushTasks()
  t.is(people.counts.find, 2)
  t.deepEqual(ref.getSnapshot()?.data, [person])
})

test('a custom id predicate can match more than the cached id', async t => {
  const child = { ...person, id: 2, parentId: 1 }
  const { figbird, feathers } = createTestApp(
    createSchema({
      services: {
        people: service<{ item: Person & { parentId?: number } }>().operators({
          id: id => row => row.id === id || row.parentId === id,
        }),
      },
    }),
    { people: { data: { 1: person, 2: child } } },
  )
  t.teardown(() => figbird.dispose())
  const plain = figbird.query(figbird.q.people.get(1))
  t.teardown(plain.subscribe(() => {}))
  await plain.suspensePromise()
  const list = figbird.query(figbird.q.people.where({ id: 1 }).all())
  t.teardown(list.subscribe(() => {}, { staleTime: Infinity }))
  await flushTasks()
  t.is(feathers.service('people').counts.find, 1)
  t.deepEqual(list.getSnapshot().data, [person, child])
})

test('offset pagination describes the same server policy that its pages use', async t => {
  const { figbird, people } = fixture()
  t.teardown(() => figbird.dispose())
  const b = figbird.q.people.where({ include: ['reports'] }).paginate({ pageSize: 5 })
  const ref = figbird.query(b)
  t.teardown(ref.subscribe(() => {}))
  await flushTasks()
  t.is(figbird.explain(b).nodes[0]?.class, 'server-authoritative')
  t.is(figbird.inspectRelational()[0]?.pagination?.realtime, 'reconcile')
  people.data[1] = person
  people.emit('created', person)
  await flushTasks()
  t.deepEqual(ref.getSnapshot().data, [person])
  t.is(people.counts.find, 2)
})

test('schema predicates take precedence, combine with regular fields and stay local', async t => {
  const { figbird, people } = fixture()
  t.teardown(() => figbird.dispose())
  const b = figbird.q.people.where({ $startsWith: 'A', id: { $lt: 3 } })
  const ref = figbird.query(b)
  t.teardown(ref.subscribe(() => {}))
  await flushTasks()
  const calls = people.counts.find
  people.emit('created', person)
  people.emit('created', { ...person, id: 2, name: 'Bea' })
  people.emit('created', { ...person, id: 3 })
  await flushTasks()
  t.deepEqual(ref.getSnapshot().data, [person])
  t.is(people.counts.find, calls)
  t.is(figbird.explain(b).nodes[0]?.class, 'local-exact')
  t.is(figbird.explain(b.server()).nodes[0]?.class, 'server-authoritative')
})

test('declarations follow their service through relationships and aliased paths', async t => {
  const { figbird, people, teams } = fixture()
  t.teardown(() => figbird.dispose())
  people.data[1] = person
  const b = figbird.q.teams.get(1).related('lead', p => p.where({ include: ['reports'] }))
  const [root, lead] = figbird.explain(b).nodes
  t.deepEqual(root?.reasons, [{ code: 'server-flag', detail: 'service().server()' }])
  t.deepEqual(lead?.reasons, [{ code: 'server-only-operator', detail: 'include' }])
  const ref = figbird.query(b)
  t.teardown(ref.subscribe(() => {}))
  await flushTasks()
  const calls = people.counts.find
  people.data[1] = { ...person, name: 'Grace' }
  people.emit('patched', people.data[1])
  await flushTasks()
  t.is(people.counts.find, calls + 1)
  t.is(ref.getSnapshot().data?.lead?.name, 'Grace')
  t.is(teams.counts.get, 1)
  teams.emit('patched', { id: 1, leadId: 2 })
  await flushTasks()
  t.is(teams.counts.get, 2)
  t.is(ref.getSnapshot().data?.lead?.name, 'Grace')
})

test('only defined predicate keys apply, including logical branches', t => {
  const { figbird } = fixture()
  t.teardown(() => figbird.dispose())
  const { people, other, teams } = figbird.q
  t.is(figbird.explain(people.where({ include: undefined })).nodes[0]?.class, 'local-exact')
  t.is(figbird.explain(people.orderBy('status')).nodes[0]?.class, 'server-window')
  t.is(figbird.explain(other.where({ include: true })).nodes[0]?.class, 'local-exact')
  t.is(figbird.explain(people.where({ $or: [{ status: 'all' }] })).nodes[0]?.realtime, 'refetch')
  t.is(
    figbird.explain(people.where({ $and: [{ $startsWith: 'A' }] })).nodes[0]?.realtime,
    'refetch',
  )
  t.is(figbird.explain(people.get(1).where({ $startsWith: 'A' })).nodes[0]?.realtime, 'refetch')
  t.is(figbird.explain(teams.all()).nodes[0]?.class, 'server-authoritative')
})

test('service declarations cannot replace built-in query controls', t => {
  for (const key of ['$limit', '$select', '$or', '$in']) {
    t.throws(
      () =>
        createSchema({ services: { people: api('api/people').operators({ [key]: 'server' }) } }),
      { message: /built-in/ },
    )
  }
})
