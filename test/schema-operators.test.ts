import test from 'ava'
import { createSchema, FeathersAdapter, Figbird, service } from '../lib'
import { deferred } from './mutation-test-helpers.js'
import { flushTasks } from './clock.js'
import { createTestApp, mockFeathers } from './helpers.js'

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

for (const kind of ['schema', 'network-only'] as const) {
  for (const fields of [['id'], ['id', 'status']] as const) {
    test(`a ${kind} predicate never sees a patch reply selecting ${fields.join(', ')} and the queue drains`, async t => {
      const seen: Person[] = []
      const prefix = (value: unknown) => (row: Person) => {
        seen.push(row)
        return row.name.startsWith(String(value))
      }
      const declaration = service<{ item: Person }>()
      const { figbird, feathers } = createTestApp(
        createSchema({
          services: {
            people: kind === 'schema' ? declaration.operators({ $prefix: prefix }) : declaration,
          },
        }),
        { people: { data: { 1: person } } },
        kind === 'schema'
          ? {}
          : { operators: { $prefix: value => row => prefix(value)(row as Person) } },
      )
      t.teardown(() => figbird.dispose())
      const people = feathers.service('people')
      const list =
        kind === 'schema'
          ? figbird.query(figbird.q.people.where({ $prefix: 'A' }).all())
          : figbird.queryDesc(
              { serviceName: 'people', method: 'find', params: { query: { $prefix: 'A' } } },
              { fetchPolicy: 'network-only' },
            )
      t.teardown(list.subscribe(() => {}))
      await flushTasks()
      const calls: string[] = []
      const reply = fields.length === 1 ? { id: 1 } : { id: 1, status: 'active' }
      const second = deferred<Person>()
      Object.assign(people, {
        patch: async (_id: number, data: { name: string }) => {
          calls.push(data.name)
          if (calls.length > 1) return second.promise
          people.data[1] = { ...person, name: data.name }
          return reply
        },
      })
      const write = figbird.m.people.patch(
        1,
        { name: 'Alice' },
        { params: { query: { $select: fields } } },
      )
      const next = figbird.m.people.confirmed.patch(1, { name: 'Anna' })
      t.deepEqual(await write, reply)
      await flushTasks()
      t.deepEqual(calls, ['Alice', 'Anna'])
      t.deepEqual(figbird.getState().get('people')?.entities.get('1'), { ...person, name: 'Alice' })
      const final = { ...person, name: 'Anna' }
      people.data[1] = final
      second.resolve(final)
      await next
      await flushTasks()
      t.deepEqual(list.getSnapshot()?.data, [final])
      t.true(seen.length > 0)
      t.true(seen.every(row => typeof row.name === 'string'))
      t.deepEqual(figbird.mutating.getSnapshot(), [])
    })
  }
}

for (const batch of [false, true]) {
  test(`a successful ${batch ? 'bulk' : 'single'} create with a projected reply does not announce a deletion or seed another get`, async t => {
    const { figbird, people } = fixture()
    t.teardown(() => figbird.dispose())
    const list = figbird.query(figbird.q.people.all())
    t.teardown(list.subscribe(() => {}))
    await list.suspensePromise()
    const created = deferred<void>()
    const read = deferred<void>()
    const draft = { id: 1, name: 'Ada' }
    Object.assign(people, {
      create: async () => {
        await created.promise
        people.data[1] = person
        return batch ? [{ id: 1 }] : { id: 1 }
      },
    })
    const get = people.get.bind(people)
    people.get = async (id, params) => {
      await read.promise
      return get(id, params)
    }
    const find = people.find.bind(people)
    people.find = async params => {
      await read.promise
      return find(params)
    }
    const options = { params: { query: { $select: ['id'] } } }
    const write = batch
      ? figbird.m.people.create([draft], options)
      : figbird.m.people.create(draft, options)
    await flushTasks()
    const errors: string[] = []
    const detail = figbird.query(figbird.q.people.get(1))
    t.teardown(
      detail.subscribe(state => {
        if (state.error) errors.push(state.error.name)
      }),
    )
    await flushTasks()
    t.deepEqual(list.getSnapshot().data, [draft])
    t.deepEqual(detail.getSnapshot().data, draft)
    created.resolve()
    await write
    await flushTasks()
    t.deepEqual(errors, [])
    t.deepEqual(list.getSnapshot().data, [draft])
    t.is(list.rootMetadata().total, 1)
    t.false(figbird.getState().get('api/people')?.entities.has('1'))
    read.resolve()
    await flushTasks()
    t.deepEqual(list.getSnapshot().data, [person])
    t.deepEqual(detail.getSnapshot().data, person)
  })
}

test('a short batch reply refreshes a detail omitted from the response', async t => {
  const { figbird, people } = fixture()
  t.teardown(() => figbird.dispose())
  const second = { ...person, id: 2, name: 'Ann' }
  const gate = deferred<void>()
  Object.assign(people, {
    create: async () => {
      await gate.promise
      people.data[1] = person
      people.data[2] = second
      return [{ id: 1 }]
    },
  })
  const write = figbird.m.people.create([{ id: 1 }, { id: 2 }], {
    params: { query: { $select: ['id'] } },
  })
  const detail = figbird.query(figbird.q.people.get(2))
  t.teardown(detail.subscribe(() => {}))
  await flushTasks()
  gate.resolve()
  await write
  await flushTasks()
  t.deepEqual(detail.getSnapshot().data, second)
})

test('a full fetch equal to a batch draft enables immediate filtering of the next edit', async t => {
  const { figbird, people } = fixture()
  t.teardown(() => figbird.dispose())
  const all = figbird.query(figbird.q.people.all())
  const startsWithA = figbird.query(figbird.q.people.where({ $startsWith: 'A' }).all())
  t.teardown(all.subscribe(() => {}))
  t.teardown(startsWithA.subscribe(() => {}))
  await flushTasks()
  const gate = deferred<void>()
  Object.assign(people, {
    create: async () => {
      await gate.promise
      return [{ id: 1 }]
    },
  })
  const create = figbird.m.people.create([person], { params: { query: { $select: ['id'] } } })
  people.data[1] = { ...person }
  all.refetch()
  await flushTasks()
  const fetch = people.find.bind(people)
  const retry = deferred<void>()
  people.find = async params => {
    await retry.promise
    return fetch(params)
  }
  gate.resolve()
  await create
  await flushTasks()
  t.deepEqual(figbird.getState().get('api/people')?.entities.get('1'), person)
  retry.resolve()
  await flushTasks()
  t.deepEqual(startsWithA.getSnapshot().data, [person])
  const patch = deferred<Person>()
  people.patch = () => patch.promise
  const write = figbird.m.people.patch(1, { name: 'Bea' })
  const during = startsWithA.getSnapshot().data
  patch.resolve({ ...person, name: 'Bea' })
  await write
  t.deepEqual(during, [])
})

test('a batch create with projected replies refreshes complete rows for predicates', async t => {
  const { figbird, people } = fixture()
  t.teardown(() => figbird.dispose())
  const list = figbird.query(figbird.q.people.where({ $startsWith: 'A' }).all())
  t.teardown(list.subscribe(() => {}))
  await list.suspensePromise()
  const two = { ...person, id: 2, name: 'Ann' }
  const selected = [
    { id: 1, status: 'active' },
    { id: 2, status: 'active' },
  ]
  Object.assign(people, {
    create: async () => {
      people.data[1] = person
      people.data[2] = two
      return selected
    },
  })
  const reply = await figbird.m.people.create([{ id: 1 }, { id: 2 }], {
    params: { query: { $select: ['id', 'status'] } },
  })
  await flushTasks()
  t.deepEqual(reply, selected)
  t.deepEqual(list.getSnapshot().data, [person, two])
  t.deepEqual(figbird.mutating.getSnapshot(), [])
})

test('an unexpected ID-only acknowledgement refreshes only the affected detail', async t => {
  const { figbird, people } = fixture()
  t.teardown(() => figbird.dispose())
  people.data[1] = person
  people.data[2] = { ...person, id: 2 }
  const detail = figbird.query(figbird.q.people.get(1))
  const other = figbird.query(figbird.q.people.get(2))
  t.teardown(detail.subscribe(() => {}))
  t.teardown(other.subscribe(() => {}))
  await flushTasks()
  const calls = people.counts.get
  const changed = { ...person, name: 'Grace' }
  people.patch = async () => {
    people.data[1] = changed
    return { id: 1 }
  }
  await figbird.m.people.confirmed.patch(1, { name: 'Grace' })
  await flushTasks()
  t.deepEqual(detail.getSnapshot().data, changed)
  t.is(people.counts.get, calls + 1)
})

test('an ID-less create reply rechecks live finds without changing snapshots', async t => {
  const { figbird, people } = fixture()
  t.teardown(() => figbird.dispose())
  const query = figbird.q.people.where({ $startsWith: 'A' }).all()
  const list = figbird.query(query)
  const snapshot = figbird.query(query.snapshot())
  t.teardown(list.subscribe(() => {}))
  t.teardown(snapshot.subscribe(() => {}))
  await flushTasks()
  const calls = people.counts.find
  Object.assign(people, {
    create: async () => {
      people.data[1] = person
      return { status: 'active' }
    },
  })
  await figbird.m.people.confirmed.create(
    { name: 'Ada' },
    { params: { query: { $select: ['status'] } } },
  )
  await flushTasks()
  t.deepEqual(list.getSnapshot().data, [person])
  t.deepEqual(snapshot.getSnapshot().data, [])
  t.is(people.counts.find, calls + 1)
})

test('a matcher error during settlement cannot strand the next queued write', async t => {
  const { figbird, feathers } = createTestApp(
    createSchema({
      services: {
        people: service<{ item: Person }>().operators({
          $prefix: prefix => row => {
            if (row.name === 'error') throw new Error('matcher failed')
            return row.name.startsWith(String(prefix))
          },
        }),
      },
    }),
    { people: { data: { 1: person } } },
  )
  t.teardown(() => figbird.dispose())
  const list = figbird.query(figbird.q.people.where({ $prefix: 'A' }).all())
  t.teardown(list.subscribe(() => {}))
  await list.suspensePromise()
  let calls = 0
  feathers.service('people').patch = async () =>
    ++calls === 1 ? { ...person, name: 'error' } : person
  const first = figbird.m.people.confirmed.patch(1, { name: 'error' })
  const second = figbird.m.people.confirmed.patch(1, { name: 'Ada' })
  await t.throwsAsync(first, { message: 'matcher failed' })
  await flushTasks()
  t.is(calls, 2)
  await second
  t.deepEqual(figbird.mutating.getSnapshot(), [])
})

for (const method of ['create', 'patch'] as const) {
  test(`a partial optimistic ${method} reaches the server without passing a draft to a typed predicate`, async t => {
    const seen: Person[] = []
    const { figbird, feathers } = createTestApp(
      createSchema({
        services: {
          people: service<{ item: Person }>().operators({
            $prefix: prefix => row => {
              seen.push(row)
              return row.name.startsWith(String(prefix))
            },
          }),
        },
      }),
      { people: { data: {} } },
    )
    t.teardown(() => figbird.dispose())
    const people = feathers.service('people')
    const ref = figbird.query(figbird.q.people.where({ $prefix: 'A' }).all())
    t.teardown(ref.subscribe(() => {}))
    await ref.suspensePromise()
    const gate = deferred<Person>()
    let calls = 0
    Object.assign(people, {
      [method]: () => {
        calls++
        return gate.promise
      },
    })
    const input = { id: 1, status: 'active' } as const
    const write =
      method === 'create' ? figbird.m.people.create(input) : figbird.m.people.patch(1, input)
    await flushTasks()
    t.is(calls, 1)
    t.deepEqual(seen, [])
    t.deepEqual(ref.getSnapshot().data, [])
    people.data[1] = person
    gate.resolve(person)
    await write
    await flushTasks()
    t.deepEqual(figbird.mutating.getSnapshot(), [])
    t.deepEqual(ref.getSnapshot().data, [person])
    t.true(seen.length > 0)
    t.true(seen.every(item => item.name === 'Ada'))
  })
}

for (const registration of ['schema', 'global'] as const) {
  test(`batch creates keep partial rows out of ${registration} predicates`, async t => {
    const seen: string[] = []
    const $prefix = (value: unknown) => (row: Person) => {
      seen.push(row.name)
      return row.name.startsWith(String(value))
    }
    const people = service<{ item: Person }>()
    const { figbird, feathers } = createTestApp(
      createSchema({
        services: { people: registration === 'schema' ? people.operators({ $prefix }) : people },
      }),
      { people: { data: {} } },
      registration === 'global'
        ? { operators: { $prefix: value => row => $prefix(value)(row as Person) } }
        : {},
    )
    t.teardown(() => figbird.dispose())
    const ref =
      registration === 'schema'
        ? figbird.query(figbird.q.people.where({ $prefix: 'A' }).all())
        : figbird.queryDesc(
            {
              serviceName: 'people',
              method: 'find',
              params: { query: { $prefix: 'A' } },
            },
            { fetchPolicy: 'network-only' },
          )
    t.teardown(ref.subscribe(() => {}))
    await flushTasks()
    const gate = deferred<Person[]>()
    const api = feathers.service('people')
    let calls = 0
    Object.assign(api, {
      create: () => {
        calls++
        return gate.promise
      },
    })
    const write = figbird.m.people.create([{ id: 1 }, { id: 2 }])
    await flushTasks()
    t.is(calls, 1)
    t.deepEqual(seen, [])
    t.deepEqual(ref.getSnapshot()?.data, [])
    api.data[1] = person
    gate.resolve([person, { ...person, id: 2, name: 'Bea' }])
    await write
    await flushTasks()
    t.deepEqual(figbird.mutating.getSnapshot(), [])
    t.deepEqual(ref.getSnapshot()?.data, [person])
    t.true(seen.includes('Ada'))
    t.true(seen.includes('Bea'))
  })
}

test('a queued patch keeps a create draft partial until the server supplies its missing fields', async t => {
  const { figbird, people } = fixture()
  t.teardown(() => figbird.dispose())
  const ref = figbird.query(figbird.q.people.where({ $startsWith: 'A' }).all())
  t.teardown(ref.subscribe(() => {}))
  await ref.suspensePromise()
  const create = deferred<Person>()
  const patch = deferred<Person>()
  Object.assign(people, { create: () => create.promise, patch: () => patch.promise })
  const first = figbird.m.people.create({ id: 1 })
  const second = figbird.m.people.patch(1, { status: 'offboarded' })
  await flushTasks()
  t.deepEqual(ref.getSnapshot().data, [])
  people.data[1] = person
  create.resolve(person)
  await first
  await flushTasks()
  t.deepEqual(ref.getSnapshot().data, [{ ...person, status: 'offboarded' }])
  patch.reject(new Error('rejected'))
  await t.throwsAsync(second, { message: 'rejected' })
  await flushTasks()
  t.deepEqual(ref.getSnapshot().data, [person])
  t.deepEqual(figbird.mutating.getSnapshot(), [])
})

test('a complete optimistic item and patches on a known row still match locally', async t => {
  const { figbird, people } = fixture()
  t.teardown(() => figbird.dispose())
  const ref = figbird.query(figbird.q.people.where({ $startsWith: 'A' }).all())
  t.teardown(ref.subscribe(() => {}))
  await ref.suspensePromise()
  const gate = deferred<Person>()
  Object.assign(people, { create: () => gate.promise })
  const write = figbird.m.people.create({ id: 1 }, { optimisticItem: person })
  t.deepEqual(ref.getSnapshot().data, [person])
  people.data[1] = person
  gate.resolve(person)
  await write
  await flushTasks()
  const patch = deferred<Person>()
  people.patch = () => patch.promise
  const rename = figbird.m.people.patch(1, { name: 'Bea' })
  t.deepEqual(ref.getSnapshot().data, [])
  delete people.data[1]
  patch.resolve({ ...person, name: 'Bea' })
  await rename
})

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

for (const policy of ['service', 'relation', 'parameter'] as const) {
  test(`a dotted filter cannot use a raw event in place of a computed ${policy} result`, async t => {
    const people = api('api/people')
    const { figbird, feathers } = createTestApp(
      createSchema({
        services: {
          people: policy === 'service' ? people.server() : people.operators({ include: 'server' }),
          teams: service<{ item: { id: number; leadId: number; title: string } }>(),
        },
        relationships: {
          teams: ({ one }) => ({
            lead: one({ sourceField: 'leadId', destService: 'people', destField: 'id' }),
          }),
        },
      }),
      {
        'api/people': { data: { 1: { ...person, name: 'computed' } } },
        teams: { data: { 1: { id: 1, leadId: 1, title: 'A' } } },
      },
    )
    t.teardown(() => figbird.dispose())
    const base = figbird.q.teams.where({ 'lead.name': 'computed' })
    const query = base.related('lead', p =>
      policy === 'relation'
        ? p.server()
        : policy === 'parameter'
          ? p.where({ include: ['reports'] })
          : p,
    )
    const ref = figbird.query(query)
    t.teardown(ref.subscribe(() => {}))
    await ref.suspensePromise()
    t.is(ref.getSnapshot().data?.[0]?.lead?.name, 'computed')
    feathers.service('api/people').emit('patched', { ...person, name: 'raw' })
    await flushTasks()
    const teams = feathers.service('teams')
    const calls = teams.counts.find
    teams.data[1] = { id: 1, leadId: 1, title: 'B' }
    teams.emit('patched', teams.data[1])
    await flushTasks()
    t.is(ref.getSnapshot().data?.[0]?.title, 'B')
    t.is(ref.getSnapshot().data?.[0]?.lead?.name, 'computed')
    t.is(teams.counts.find, calls + 1)
    t.is(figbird.explain(query).nodes[0]?.class, 'server-authoritative')
    // The computed name can change when another field changes.
    delete teams.data[1]
    feathers.service('api/people').emit('patched', { ...person, name: 'raw', status: 'offboarded' })
    await flushTasks()
    t.deepEqual(ref.getSnapshot().data, [])
  })
}

test('a self-referential get rechecks a computed manager even when their raw name is unchanged', async t => {
  const { figbird, feathers } = createTestApp(
    createSchema({
      services: { people: service<{ item: { id: number; managerId?: number; name: string } }>() },
      relationships: {
        people: ({ one }) => ({
          manager: one({ sourceField: 'managerId', destService: 'people', destField: 'id' }),
        }),
      },
    }),
    {
      people: { data: { 1: { id: 1, name: 'Ada', managerId: 2 }, 2: { id: 2, name: 'computed' } } },
    },
  )
  t.teardown(() => figbird.dispose())
  const query = figbird.q.people
    .get(1)
    .where({ 'manager.name': 'computed' })
    .related('manager', p => p.server())
  const ref = figbird.query(query)
  t.teardown(ref.subscribe(() => {}))
  await ref.suspensePromise()
  const people = feathers.service('people')
  people.emit('patched', { id: 2, name: 'raw', active: true })
  await flushTasks()
  const calls = people.counts.get
  people.data[1] = { id: 1, name: 'updated', managerId: 2 }
  people.emit('patched', { id: 2, name: 'raw', active: false })
  await flushTasks()
  t.is(people.counts.get, calls + 1)
  t.is(ref.getSnapshot().data?.name, 'updated')
})

for (const change of ['event', 'sibling get', 'scoped refetch'] as const) {
  test(`filtered relation updates parent membership (${change})`, async t => {
    const { figbird, feathers } = createTestApp(
      createSchema({
        services: {
          people: api('api/people'),
          roles: service<{
            item: { id: number; personId: number; title: string; active: boolean }
          }>().operators({ $current: value => role => role.active === value }),
        },
        relationships: {
          people: ({ one }) => ({
            currentRole: one({
              sourceField: 'id',
              destService: 'roles',
              destField: 'personId',
              query: { $current: true },
            }),
          }),
        },
      }),
      {
        'api/people': { data: { 1: person } },
        roles: { data: { 2: { id: 2, personId: 1, title: 'Engineer', active: true } } },
      },
    )
    t.teardown(() => figbird.dispose())
    const query = figbird.q.people
      .where({ 'currentRole.title': 'Engineer' })
      .related('currentRole', r => (change === 'scoped refetch' ? r.server() : r))
    const ref = figbird.query(query)
    t.teardown(ref.subscribe(() => {}))
    await ref.suspensePromise()
    t.is(ref.getSnapshot().data?.[0]?.currentRole?.title, 'Engineer')
    delete feathers.service('api/people').data[1]
    const roles = feathers.service('roles')
    roles.data[2] = { ...roles.data[2], active: false }
    if (change === 'event') roles.emit('patched', roles.data[2])
    else if (change === 'scoped refetch') {
      delete roles.data[2]
      figbird.refetch('roles')
    } else {
      const detail = figbird.query(figbird.q.roles.get(2))
      t.teardown(detail.subscribe(() => {}))
      detail.refetch()
    }
    await flushTasks()
    t.deepEqual(ref.getSnapshot().data, [])
    t.is(figbird.explain(query).nodes[0]?.class, 'server-authoritative')
    if (change === 'event') t.is(roles.counts.find, 1)
  })
}

test('computed dependencies refresh both child filters and junction filters', async t => {
  const { figbird, feathers } = createTestApp(
    createSchema({
      services: {
        projects: service<{ item: { id: number } }>(),
        teams: service<{ item: { id: number; projectId: number; leadId: number } }>(),
        people: api('api/people').server(),
      },
      relationships: {
        projects: ({ many }) => ({
          teams: many({ sourceField: 'id', destService: 'teams', destField: 'projectId' }),
          leads: many(
            {
              sourceField: 'id',
              destService: 'teams',
              destField: 'projectId',
              query: { 'lead.name': 'computed' },
            },
            { sourceField: 'leadId', destService: 'people', destField: 'id' },
          ),
        }),
        teams: ({ one }) => ({
          lead: one({ sourceField: 'leadId', destService: 'people', destField: 'id' }),
        }),
      },
    }),
    {
      projects: { data: { 1: { id: 1 } } },
      teams: { data: { 1: { id: 1, projectId: 1, leadId: 1 } } },
      'api/people': { data: { 1: { ...person, name: 'computed' } } },
    },
  )
  t.teardown(() => figbird.dispose())
  const ref = figbird.query(
    figbird.q.projects
      .related('teams', teams => teams.where({ 'lead.name': 'computed', id: 1 }).related('lead'))
      .related('leads'),
  )
  t.teardown(ref.subscribe(() => {}))
  await ref.suspensePromise()
  const people = feathers.service('api/people')
  people.emit('patched', person)
  await flushTasks()
  t.is(ref.getSnapshot().data?.[0]?.teams.length, 1)
  t.is(ref.getSnapshot().data?.[0]?.leads.length, 1)
  delete feathers.service('teams').data[1]
  people.emit('patched', { ...person, status: 'offboarded' })
  await flushTasks()
  t.deepEqual(ref.getSnapshot().data?.[0]?.teams, [])
  t.deepEqual(ref.getSnapshot().data?.[0]?.leads, [])
  t.is(feathers.service('projects').counts.find, 1)
})

test('a server-owned junction can change membership without changing either foreign key', async t => {
  const { figbird, feathers } = createTestApp(
    createSchema({
      services: {
        teams: service<{ item: { id: number } }>(),
        memberships: service<{ item: { id: number; teamId: number; userId: number } }>().server(),
        people: api('api/people'),
      },
      relationships: {
        teams: ({ many }) => ({
          members: many(
            { sourceField: 'id', destService: 'memberships', destField: 'teamId' },
            { sourceField: 'userId', destService: 'people', destField: 'id' },
          ),
        }),
      },
    }),
    {
      teams: { data: { 1: { id: 1 } } },
      memberships: { data: { 1: { id: 1, teamId: 1, userId: 1 } } },
      'api/people': { data: { 1: person } },
    },
  )
  t.teardown(() => figbird.dispose())
  const ref = figbird.query(figbird.q.teams.where({ 'members.name': 'Ada' }).related('members'))
  t.teardown(ref.subscribe(() => {}))
  await ref.suspensePromise()
  const memberships = feathers.service('memberships')
  const row = memberships.data[1]
  memberships.emit('patched', { ...row, active: true })
  await flushTasks()
  t.deepEqual(ref.getSnapshot().data?.[0]?.members, [person])
  delete memberships.data[1]
  delete feathers.service('teams').data[1]
  memberships.emit('patched', { ...row, active: false })
  await flushTasks()
  t.deepEqual(ref.getSnapshot().data, [])
})

function customIdFixture() {
  const feathers = mockFeathers({ 'api/people': { data: { 1: person, 2: { ...person, id: 2 } } } })
  const people = feathers.service('api/people')
  const find = people.find.bind(people)
  people.find = async params => {
    const result = await find(params)
    return params?.query?.id
      ? { ...result, data: result.data.map(row => ({ ...row, name: 'computed' })) }
      : result
  }
  const figbird = new Figbird({
    schema: createSchema({ services: { people: api('api/people').operators({ id: 'server' }) } }),
    adapter: new FeathersAdapter(feathers, { batchGets: true }),
    reconcileCooldown: 0,
    retry: false,
  })
  return { people, figbird }
}

test('batched gets never substitute a custom id filter for plain gets', async t => {
  const { people, figbird } = customIdFixture()
  t.teardown(() => figbird.dispose())
  const refs = [1, 2].map(id => figbird.query(figbird.q.people.get(id)))
  for (const ref of refs) t.teardown(ref.subscribe(() => {}))
  await Promise.all(refs.map(ref => ref.suspensePromise()))
  t.deepEqual(
    refs.map(ref => ref.getSnapshot().data?.name),
    ['Ada', 'Ada'],
  )
  t.like(people.counts, { get: 2, find: 0 })
})

test('an omission from .all() cannot confirm or remove an entity through a custom id filter', async t => {
  const { people, figbird } = customIdFixture()
  t.teardown(() => figbird.dispose())
  const all = figbird.query(figbird.q.people.all())
  t.teardown(all.subscribe(() => {}))
  await all.suspensePromise()
  const plain = figbird.query(figbird.q.people.get(1))
  t.teardown(plain.subscribe(() => {}))
  await plain.suspensePromise()
  const find = people.find.bind(people)
  people.find = async params =>
    params?.query?.id ? find(params) : { data: [], total: 0, limit: 100, skip: 0 }
  people.data[1] = { ...person, name: 'updated' }
  await all.refetch()
  await flushTasks()
  t.deepEqual(plain.getSnapshot().data, people.data[1])
  t.is(people.counts.find, 1)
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
  // The same bare key is registered only on the adapter for this service.
  t.is(figbird.explain(other.where({ $or: [{ status: 'all' }] })).nodes[0]?.realtime, 'refetch')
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
