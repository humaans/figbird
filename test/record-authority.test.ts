// Exercise the same user-visible invariants across the independent ways a
// write or a removal can reach a reader. Failed repair reads are deliberate.
import test from 'ava'
import { createSchema, service } from '../lib'
import { flushTasks } from './clock.js'
import { createTestApp } from './helpers.js'
import { deferred } from './mutation-test-helpers.js'

type Person = { id: number; name: string; status: string }
const ada = { id: 1, name: 'Ada', status: 'active' }
const peer = { id: 2, name: 'Bea', status: 'active' }
const schema = createSchema({
  services: { people: service<{ item: Person }>().operators({ status: 'server' }) },
})

function app(data: Record<number, Person> = {}) {
  const { figbird, feathers } = createTestApp(
    schema,
    { people: { data } },
    { queryAwareFind: true },
  )
  return { figbird, people: feathers.service('people') }
}

const offline = async () => {
  throw new Error('offline')
}

// A create establishes a rollback point. Only a full record can supersede
// it. Rejecting a later edit cannot erase the create or keep the edit.
for (const shape of ['single', 'batch'] as const)
  for (const timing of ['before', 'after'] as const)
    for (const evidence of [
      'full reply',
      'selected reply',
      'ID only',
      'verified read',
      'realtime',
    ] as const)
      test(`${shape} create, edit ${timing} acknowledgement, ${evidence}: rollback survives offline`, async t => {
        const { figbird, people } = app()
        t.teardown(() => figbird.dispose())
        const list = figbird.query(figbird.q.people.all())
        t.teardown(list.subscribe(() => {}))
        await list.suspensePromise()
        const created = deferred<void>()
        const renamed = deferred<Person>()
        const verified = { ...ada, name: 'Ada L.' }
        const draft = { id: 1, name: 'Ada' }
        const full = evidence === 'full reply'
        const response = full ? verified : evidence === 'selected reply' ? draft : { id: 1 }
        Object.assign(people, {
          create: async () => {
            await created.promise
            return shape === 'batch' ? [response] : response
          },
          patch: () => renamed.promise,
        })
        const params = full ? {} : { params: { query: { $select: Object.keys(response) } } }
        const create =
          shape === 'batch'
            ? figbird.m.people.create([draft], params)
            : figbird.m.people.create(draft, params)
        const detail = figbird.query(figbird.q.people.get(1))
        const errors: string[] = []
        t.teardown(
          detail.subscribe(s => {
            if (s.error) errors.push(s.error.name)
          }),
        )
        await flushTasks()
        t.deepEqual(detail.getSnapshot().data, draft)
        const rename = () => figbird.m.people.patch(1, { name: 'rejected' })
        let write = timing === 'before' ? rename() : undefined
        if (evidence === 'verified read') people.data[1] = verified
        else Object.assign(people, { find: offline, get: offline })
        if (evidence === 'realtime') people.emit('created', verified)
        created.resolve()
        await create
        await flushTasks()
        Object.assign(people, { find: offline, get: offline })
        write ??= rename()
        await flushTasks()
        const during = detail.getSnapshot().data?.name
        renamed.reject(new Error('rejected'))
        await t.throwsAsync(write, { message: 'rejected' })
        await flushTasks()
        const expected =
          full || evidence === 'verified read' || evidence === 'realtime' ? verified : draft
        t.deepEqual(detail.getSnapshot().data, expected)
        t.deepEqual(list.getSnapshot().data, [expected])
        t.is(list.rootMetadata().total, 1)
        t.false(errors.includes('ItemRemovedError'))
        t.is(during, 'rejected')
        t.deepEqual(figbird.mutating.getSnapshot(), [])
      })

// With identical server evidence the source of a deletion makes no difference.
// A snapshot stays frozen. A server-owned survivor keeps its computed value.
for (const source of ['realtime', 'confirmed', 'optimistic', 'verified absence'] as const)
  for (const kind of ['schema', 'select', 'explicit'] as const)
    for (const recovery of ['offline', 'success'] as const)
      test(`${source} deletion, ${kind} list, ${recovery}: remove once and retain other values`, async t => {
        const { figbird, people } = app({ 1: ada, 2: peer })
        t.teardown(() => figbird.dispose())
        const q = figbird.q.people
        const all = figbird.query(q.all())
        const detail = figbird.query(q.get(1))
        const frozen = figbird.query(q.all().snapshot())
        for (const ref of [all, detail, frozen]) t.teardown(ref.subscribe(() => {}))
        await flushTasks()
        const computed = { ...peer, name: 'Bea (manager)' }
        const find = people.find.bind(people)
        let reads = 0
        people.find = async params => {
          const filter = params?.query ?? {}
          if (!filter.$select && !filter.status && !filter.title) return find(params)
          if (++reads > 1 && recovery === 'offline') return offline()
          const data = people.data[1] ? [ada, computed] : [computed]
          return { data, total: data.length, limit: 10, skip: 0 }
        }
        const projected = figbird.query(
          kind === 'schema'
            ? q.where({ status: 'active' })
            : kind === 'select'
              ? q.where({ $select: ['id', 'name'] })
              : q.where({ title: 'computed' }).server(),
        )
        t.teardown(projected.subscribe(() => {}))
        await projected.suspensePromise()
        t.deepEqual(projected.getSnapshot().data, [ada, computed])
        delete people.data[1]
        people.remove = async () => ada
        if (source === 'verified absence') all.refetch()
        else if (source === 'realtime') people.emit('removed', { id: 1 })
        else
          await (source === 'confirmed' ? figbird.m.people.confirmed : figbird.m.people).remove(1)
        await flushTasks()
        t.deepEqual(all.getSnapshot().data, [peer])
        t.deepEqual(frozen.getSnapshot().data, [ada, peer])
        t.is(detail.getSnapshot().error?.name, 'ItemRemovedError')
        t.deepEqual(projected.getSnapshot().data, [computed])
        t.is(projected.rootMetadata().total, 1)
        t.is(projected.getSnapshot().error?.message, recovery === 'offline' ? 'offline' : undefined)
        t.is(reads, 2)
      })

for (const verified of [false, true])
  test(`a later omission only retires an accepted draft after verification (verified=${verified})`, async t => {
    const { figbird, people } = app()
    t.teardown(() => figbird.dispose())
    const list = figbird.query(figbird.q.people.all())
    t.teardown(list.subscribe(() => {}))
    await list.suspensePromise()
    const find = people.find.bind(people)
    const draft = { id: 1, name: 'Ada' }
    Object.assign(people, { create: async () => draft, find: offline, get: offline })
    const create = figbird.m.people.create(draft, {
      params: { query: { $select: ['id', 'name'] } },
    })
    const detail = figbird.query(figbird.q.people.get(1))
    t.teardown(detail.subscribe(() => {}))
    await create
    await flushTasks()
    t.deepEqual(detail.getSnapshot().data, draft)
    t.deepEqual(list.getSnapshot().data, [draft])
    let checked = false
    people.find = async params => {
      if (params?.query?.id) {
        checked = true
        if (!verified) return offline()
      }
      return find(params)
    }
    list.refetch()
    await flushTasks()
    t.true(checked)
    if (verified) {
      t.is(detail.getSnapshot().error?.name, 'ItemRemovedError')
      t.deepEqual(list.getSnapshot().data, [])
    } else {
      t.deepEqual(detail.getSnapshot().data, draft)
      t.not(detail.getSnapshot().error?.name, 'ItemRemovedError')
    }
  })

for (const shape of ['single', 'batch', 'confirmed row'] as const)
  for (const source of ['realtime', 'verified absence'] as const)
    test(`${shape}: ${source} during an edit cannot replay the edit over a deletion`, async t => {
      const confirmed = shape === 'confirmed row'
      const { figbird, people } = app(confirmed ? { 1: ada } : {})
      t.teardown(() => figbird.dispose())
      const list = figbird.query(figbird.q.people.all())
      t.teardown(list.subscribe(() => {}))
      await list.suspensePromise()
      const find = people.find.bind(people)
      const draft = { id: 1, name: 'Ada' }
      const edit = deferred<Person>()
      Object.assign(people, {
        create: async () => (shape === 'batch' ? [draft] : draft),
        get: offline,
        find: offline,
        patch: () => edit.promise,
      })
      const opts = { params: { query: { $select: ['id', 'name'] } } }
      const create = confirmed
        ? undefined
        : shape === 'batch'
          ? figbird.m.people.create([draft], opts)
          : figbird.m.people.create(draft, opts)
      const detail = figbird.query(figbird.q.people.get(1))
      t.teardown(detail.subscribe(() => {}))
      await create
      await flushTasks()
      const rename = figbird.m.people.patch(1, { name: 'rejected' })
      await flushTasks()
      t.is(detail.getSnapshot().data?.name, 'rejected')
      delete people.data[1]
      if (source === 'verified absence') {
        people.find = find
        list.refetch()
      } else people.emit('removed', { id: 1 })
      await flushTasks()
      const during = list.getSnapshot().data
      Object.assign(people, { find: offline })
      edit.reject(new Error('rejected'))
      await t.throwsAsync(rename, { message: 'rejected' })
      await flushTasks()
      t.is(detail.getSnapshot().error?.name, 'ItemRemovedError')
      t.deepEqual(list.getSnapshot().data, [])
      t.is(list.rootMetadata().total, 0)
      t.deepEqual(during, [])
    })

for (const batch of [false, true])
  for (const kind of ['find', 'all', 'filtered find', 'filtered all'] as const)
    for (const timing of ['pending', 'accepted'] as const)
      test(`${kind} sent during a create cannot drop it when ${timing} (batch=${batch})`, async t => {
        const { figbird, people } = app()
        t.teardown(() => figbird.dispose())
        const q = figbird.q.people
        const query = kind.startsWith('filtered') ? q.where({ name: 'Ada' }) : q
        const list = figbird.query(kind.endsWith('all') ? query.all() : query)
        t.teardown(list.subscribe(() => {}))
        await list.suspensePromise()
        const draft = { id: 1, name: 'Ada' }
        const gate = deferred<void>()
        const read = deferred<void>()
        Object.assign(people, {
          create: async () => {
            await gate.promise
            return batch ? [draft] : draft
          },
        })
        const opts = { params: { query: { $select: ['id', 'name'] } } }
        const create = batch
          ? figbird.m.people.create([draft], opts)
          : figbird.m.people.create(draft, opts)
        await flushTasks()
        t.deepEqual(list.getSnapshot().data, [draft])
        let reads = 0
        people.find = async () => {
          if (++reads > 1) return offline()
          await read.promise
          return { data: [], total: 0, skip: 0, limit: 10 }
        }
        list.refetch()
        await flushTasks()
        t.is(reads, 1)
        if (timing === 'pending') {
          read.resolve()
          await flushTasks()
        }
        const during = list.getSnapshot().data
        gate.resolve()
        await create
        if (timing === 'accepted') read.resolve()
        await flushTasks()
        t.deepEqual(list.getSnapshot().data, [draft])
        t.deepEqual(during, [draft])
        t.is(list.rootMetadata().total, 1)
        t.is(list.getSnapshot().error?.message, 'offline')
      })

for (const batch of [false, true])
  test(`a private rollback value cannot join another reader via a later edit (batch=${batch})`, async t => {
    const { figbird, people } = app()
    t.teardown(() => figbird.dispose())
    const q = figbird.q.people
    const list = figbird.query(q.all())
    t.teardown(list.subscribe(() => {}))
    await list.suspensePromise()
    const find = people.find.bind(people)
    const draft = { id: 1, name: 'Ada' }
    const edit = deferred<Person>()
    Object.assign(people, {
      create: async () => (batch ? [{ id: 1 }] : { id: 1 }),
      find: offline,
      patch: () => edit.promise,
    })
    const opts = { params: { query: { $select: ['id'] } } }
    if (batch) await figbird.m.people.create([draft], opts)
    else await figbird.m.people.create(draft, opts)
    await flushTasks()
    people.data[1] = { ...ada, name: 'ADA' }
    people.find = find
    const filtered = figbird.query(q.where({ name: 'Ada' }).all())
    const answers: unknown[] = []
    t.teardown(
      filtered.subscribe(state => {
        if (state.data) answers.push(state.data)
      }),
    )
    await filtered.suspensePromise()
    t.deepEqual(filtered.getSnapshot().data, [])
    const write = figbird.m.people.patch(1, { status: 'archived' })
    await flushTasks()
    t.is(list.getSnapshot().data?.[0]?.status, 'archived')
    edit.reject(new Error('rejected'))
    await t.throwsAsync(write)
    await flushTasks()
    t.deepEqual(filtered.getSnapshot().data, [])
    t.is(filtered.rootMetadata().total, 0)
    for (const answer of answers) t.deepEqual(answer, [])
  })

for (const batch of [false, true])
  for (const action of ['reject', 'accept', 'realtime removal'] as const)
    test(`an existing get and list agree after remove: ${action}, batch=${batch}`, async t => {
      const { figbird, people } = app()
      t.teardown(() => figbird.dispose())
      const list = figbird.query(figbird.q.people.all())
      t.teardown(list.subscribe(() => {}))
      await list.suspensePromise()
      const draft = { id: 1, name: 'Ada' }
      const created = deferred<void>()
      const removed = deferred<Person>()
      Object.assign(people, {
        create: async () => {
          await created.promise
          return batch ? [draft] : draft
        },
        remove: () => removed.promise,
        get: offline,
        find: offline,
      })
      const options = { params: { query: { $select: ['id', 'name'] } } }
      const create = batch
        ? figbird.m.people.create([draft], options)
        : figbird.m.people.create(draft, options)
      const detail = figbird.queryDesc({ serviceName: 'people', method: 'get', resourceId: 1 })
      t.teardown(detail.subscribe(() => {}))
      await flushTasks()
      created.resolve()
      await create
      await flushTasks()
      t.deepEqual(detail.getSnapshot()?.data, draft)
      const write = figbird.m.people.remove(1)
      await flushTasks()
      const during = detail.getSnapshot()?.data
      if (action === 'realtime removal') people.emit('removed', { id: 1 })
      if (action === 'accept') {
        removed.resolve(ada)
        await write
      } else {
        removed.reject(new Error('rejected'))
        await t.throwsAsync(write)
      }
      await flushTasks()
      t.is(during, null)
      t.deepEqual(detail.getSnapshot()?.data, action === 'reject' ? draft : null)
      t.deepEqual(list.getSnapshot().data, action === 'reject' ? [draft] : [])
      t.is(list.rootMetadata().total, action === 'reject' ? 1 : 0)
    })

for (const reply of ['selected', 'id', 'complete'] as const)
  for (const recovery of ['offline', 'read', 'echo'] as const)
    for (const follow of ['none', 'reject edit', 'reject remove'] as const)
      test(`patch: ${reply} reply, ${recovery}, ${follow} retains accepted changes`, async t => {
        const { figbird, people } = app({ 1: ada })
        t.teardown(() => figbird.dispose())
        const list = figbird.query(figbird.q.people.all())
        const detail = figbird.query(figbird.q.people.get(1))
        for (const ref of [list, detail]) t.teardown(ref.subscribe(() => {}))
        await flushTasks()
        const input = { ...ada, name: 'Grace' }
        const normalized = { ...input, name: 'GRACE' }
        const server = recovery === 'offline' ? input : normalized
        const ack = deferred<void>()
        const later = deferred<Person>()
        people.patch = async (_, data) => {
          if (data.name !== input.name) return later.promise
          await ack.promise
          people.data[1] = server
          if (recovery === 'echo') people.emit('patched', server)
          return reply === 'complete'
            ? server
            : reply === 'selected'
              ? { id: 1, name: 'computed' }
              : { id: 1 }
        }
        people.remove = () => later.promise
        if (recovery !== 'read') Object.assign(people, { find: offline, get: offline })
        const opts = reply === 'selected' ? { params: { query: { $select: ['id', 'name'] } } } : {}
        const first = figbird.m.people.patch(1, { name: input.name }, opts)
        await flushTasks()
        t.deepEqual(detail.getSnapshot().data, input)
        const second =
          follow === 'none'
            ? null
            : follow === 'reject edit'
              ? figbird.m.people.patch(1, { name: 'rejected' })
              : figbird.m.people.remove(1)
        ack.resolve()
        await first
        await flushTasks()
        if (second) {
          later.reject(new Error('rejected'))
          await t.throwsAsync(second)
        }
        await flushTasks()
        t.deepEqual(detail.getSnapshot().data, server)
        t.deepEqual(list.getSnapshot().data, [server])
        t.is(list.rootMetadata().total, 1)
      })

for (const mode of ['server', 'parameter'] as const)
  for (const read of ['get', 'find'] as const)
    test(`a first independent ${read} of a ${mode} relation rechecks the parent filter`, async t => {
      const { figbird, feathers } = createTestApp(
        createSchema({
          services: {
            people: service<{ item: { id: number; roleId: number } }>(),
            roles: service<{ item: { id: number; title: string } }>().operators({
              include: 'server',
            }),
          },
          relationships: {
            people: ({ one }) => ({
              role: one({ sourceField: 'roleId', destService: 'roles', destField: 'id' }),
            }),
          },
        }),
        {
          people: { data: { 1: { id: 1, roleId: 2 } } },
          roles: { data: { 2: { id: 2, title: 'Engineer' } } },
        },
      )
      t.teardown(() => figbird.dispose())
      const people = feathers.service('people')
      const roles = feathers.service('roles')
      const find = people.find.bind(people)
      let reads = 0
      people.find = async params => {
        reads++
        if (params?.query?.['role.title'] !== roles.data[2]?.title)
          return { data: [], skip: 0, total: 0, limit: 50 }
        return find(params)
      }
      const list = figbird.query(
        figbird.q.people
          .where({ 'role.title': 'Engineer' })
          .related('role', r => (mode === 'server' ? r.server() : r.where({ include: 'labels' }))),
      )
      t.teardown(list.subscribe(() => {}))
      await list.suspensePromise()
      await flushTasks()
      t.is(reads, 1)
      t.is(list.getSnapshot().data?.[0]?.role?.title, 'Engineer')
      roles.data[2] = { id: 2, title: 'Designer' }
      const sibling =
        read === 'get'
          ? figbird.query(figbird.q.roles.get(2))
          : figbird.query(figbird.q.roles.all())
      t.teardown(sibling.subscribe(() => {}))
      await sibling.suspensePromise()
      await flushTasks()
      t.deepEqual(list.getSnapshot().data, [])
      t.is(reads, 2)
    })

test('two accepted patches survive a rejected edit, then verification can restore the original value', async t => {
  const { figbird, people } = app({ 1: ada })
  t.teardown(() => figbird.dispose())
  const list = figbird.query(figbird.q.people.all())
  t.teardown(list.subscribe(() => {}))
  await list.suspensePromise()
  const find = people.find.bind(people)
  Object.assign(people, { find: offline, patch: async () => ({ id: 1 }) })
  await figbird.m.people.patch(1, { name: 'accepted' })
  await figbird.m.people.patch(1, { status: 'accepted' })
  await flushTasks()
  Object.assign(people, { patch: offline })
  await t.throwsAsync(figbird.m.people.patch(1, { name: 'rejected' }))
  await flushTasks()
  t.deepEqual(list.getSnapshot().data, [{ id: 1, name: 'accepted', status: 'accepted' }])
  people.find = find
  list.refetch()
  await flushTasks()
  t.deepEqual(list.getSnapshot().data, [ada])
})

for (const snapshot of [false, true])
  test(`a detail dispatched before a patch acknowledgement cannot erase it from another reader (snapshot=${snapshot})`, async t => {
    const { figbird, people } = app({ 1: ada })
    t.teardown(() => figbird.dispose())
    const list = figbird.query(figbird.q.people.all())
    t.teardown(list.subscribe(() => {}))
    await list.suspensePromise()
    const read = deferred<Person>()
    let calls = 0
    Object.assign(people, {
      get: async () => (++calls === 1 ? read.promise : offline()),
      patch: async () => ({ id: 1 }),
      find: offline,
    })
    const get = figbird.q.people.get(1)
    const detail = figbird.query(snapshot ? get.snapshot() : get)
    t.teardown(detail.subscribe(() => {}))
    detail.refetch()
    await flushTasks()
    t.is(calls, 1)
    await figbird.m.people.patch(1, { name: 'accepted' })
    read.resolve(ada)
    await flushTasks()
    t.deepEqual(list.getSnapshot().data, [{ ...ada, name: 'accepted' }])
  })

test('a new get waits for verification instead of seeding from an accepted edit', async t => {
  const { figbird, people } = app({ 1: ada })
  t.teardown(() => figbird.dispose())
  const list = figbird.query(figbird.q.people.all())
  t.teardown(list.subscribe(() => {}))
  await list.suspensePromise()
  const read = deferred<Person>()
  Object.assign(people, { find: offline, get: () => read.promise, patch: async () => ({ id: 1 }) })
  await figbird.m.people.patch(1, { name: 'accepted' })
  await flushTasks()
  const detail = figbird.query(figbird.q.people.get(1))
  t.teardown(detail.subscribe(() => {}))
  await flushTasks()
  t.deepEqual(list.getSnapshot().data, [{ ...ada, name: 'accepted' }])
  t.is(detail.getSnapshot().data, null)
  const server = { ...ada, name: 'ACCEPTED' }
  read.resolve(server)
  await flushTasks()
  t.deepEqual(detail.getSnapshot().data, server)
  t.deepEqual(list.getSnapshot().data, [server])
})

for (const changed of ['unrelated', 'normalized', 'both'] as const)
  test(`a partial patch retains accepted fields alongside a concurrent ${changed} change`, async t => {
    const { figbird, people } = app({ 1: ada })
    t.teardown(() => figbird.dispose())
    const detail = figbird.query(figbird.q.people.get(1))
    const list = figbird.query(figbird.q.people.all())
    for (const ref of [detail, list]) t.teardown(ref.subscribe(() => {}))
    await flushTasks()
    const ack = deferred<{ id: number }>()
    people.patch = () => ack.promise
    // Nothing on the client says whether an unrelated change holds the edit. The read does.
    if (changed !== 'unrelated') Object.assign(people, { find: offline, get: offline })
    const write = figbird.m.people.patch(
      1,
      { name: 'Grace', status: 'active' },
      { params: { query: { $select: ['id'] } } },
    )
    await flushTasks()
    const concurrent = {
      id: 1,
      name: changed === 'unrelated' ? ada.name : 'GRACE',
      status: changed === 'normalized' ? 'active' : 'inactive',
    }
    people.emit('patched', concurrent)
    await flushTasks()
    const expected = { ...concurrent, name: changed === 'unrelated' ? 'Grace' : 'GRACE' }
    people.data[1] = expected
    ack.resolve({ id: 1 })
    await write
    await flushTasks()
    t.deepEqual(detail.getSnapshot().data, expected)
    t.deepEqual(list.getSnapshot().data, [expected])
  })

// The newer event restores the original name. The older event changes
// it. Comparing fields alone would choose the wrong winner both ways.
for (const [scenario, eventVersion, eventName, reply, expectedName] of [
  ['newer write', 2, 'Other', { id: 1, updatedAt: 3 }, 'Grace'],
  ['newer event', 3, 'Ada', { id: 1, updatedAt: 2 }, 'Ada'],
  ['tied versions', 2, 'GRACE', { id: 1, updatedAt: 2 }, 'GRACE'],
  ['different reply ID', 2, 'GRACE', { id: 2, updatedAt: 3 }, 'GRACE'],
] as const)
  for (const verification of ['offline', 'stale'] as const)
    test(`a selected patch overlaps a realtime change (${scenario}, ${verification} verification)`, async t => {
      const original = { ...ada, updatedAt: 1 }
      const { figbird, people } = app({ 1: original })
      t.teardown(() => figbird.dispose())
      const list = figbird.query(figbird.q.people.all())
      const detail = figbird.query(figbird.q.people.get(1))
      for (const ref of [list, detail]) t.teardown(ref.subscribe(() => {}))
      await flushTasks()

      const result = verification === 'offline' ? reply : { ...reply, name: 'computed' }
      const ack = deferred<typeof result>()
      const verify = deferred<void>()
      const read = async () => {
        await verify.promise
        if (verification === 'offline') return offline()
        return original
      }
      Object.assign(people, {
        patch: () => ack.promise,
        get: read,
        find: async () => ({ data: [await read()], total: 1, limit: 10, skip: 0 }),
      })
      const write = figbird.m.people.patch(
        1,
        { name: 'Grace' },
        { params: { query: { $select: Object.keys(result) } } },
      )
      await flushTasks()
      const event = { ...original, name: eventName, status: 'inactive', updatedAt: eventVersion }
      people.emit('patched', event)
      await flushTasks()
      ack.resolve(result)
      await write
      await flushTasks()

      const expected = { ...event, name: expectedName }
      const check = () => {
        t.deepEqual(detail.getSnapshot().data, expected)
        t.deepEqual(list.getSnapshot().data, [expected])
      }
      t.true(list.getSnapshot().isFetching || detail.getSnapshot().isFetching)
      check()
      verify.resolve()
      await flushTasks()
      t.false(list.getSnapshot().isFetching || detail.getSnapshot().isFetching)
      check()
    })

test('an unchanged read of a realtime row during a patch cannot count as its echo', async t => {
  const { figbird, people } = app()
  t.teardown(() => figbird.dispose())
  const list = figbird.query(figbird.q.people.all())
  t.teardown(list.subscribe(() => {}))
  await list.suspensePromise()
  people.data[1] = ada
  people.emit('created', ada)
  await flushTasks()
  const ack = deferred<{ id: number }>()
  people.patch = () => ack.promise
  const write = figbird.m.people.patch(1, { name: 'accepted' })
  await flushTasks()
  list.refetch()
  await flushTasks()
  t.is(list.getSnapshot().data?.[0]?.name, 'accepted')
  people.find = offline
  ack.resolve({ id: 1 })
  await write
  await flushTasks()
  t.is(list.getSnapshot().data?.[0]?.name, 'accepted')
})

test('a first read during an uncached patch cannot erase the accepted edit', async t => {
  const { figbird, people } = app({ 1: ada })
  t.teardown(() => figbird.dispose())
  const ack = deferred<{ id: number }>()
  people.patch = () => ack.promise
  const write = figbird.m.people.patch(1, { name: 'accepted' })
  await flushTasks()
  const list = figbird.query(figbird.q.people.all())
  t.teardown(list.subscribe(() => {}))
  await flushTasks()
  t.deepEqual(list.getSnapshot().data, [{ ...ada, name: 'accepted' }])
  people.data[1] = { ...ada, name: 'accepted' }
  ack.resolve({ id: 1 })
  await write
  await flushTasks()
  t.deepEqual(list.getSnapshot().data, [{ ...ada, name: 'accepted' }])
})

for (const verified of ['Bea', 'BEA'])
  test(`verification of an earlier rename as ${verified} cannot undo the next accepted rename`, async t => {
    const { figbird, people } = app({ 1: ada })
    t.teardown(() => figbird.dispose())
    const ref = figbird.query(figbird.q.people.get(1))
    t.teardown(ref.subscribe(() => {}))
    await flushTasks()
    const verify = deferred<Person>()
    let reads = 0
    const ack = deferred<{ id: number; name: string }>()
    Object.assign(people, {
      get: async () => (++reads === 1 ? verify.promise : offline()),
      patch: async () => ({ id: 1, name: 'Bea' }),
    })
    const options = { params: { query: { $select: ['id', 'name'] } } }
    await figbird.m.people.patch(1, { name: 'Bea' }, options)
    await flushTasks()
    t.is(reads, 1)
    people.patch = () => ack.promise
    const second = figbird.m.people.patch(1, { name: 'Cara' }, options)
    await flushTasks()
    verify.resolve({ ...ada, name: verified })
    await flushTasks()
    t.is(ref.getSnapshot().data?.name, 'Cara')
    ack.resolve({ id: 1, name: 'Cara' })
    await second
    await flushTasks()
    t.is(ref.getSnapshot().data?.name, 'Cara')
  })

for (const reader of ['get', 'list', 'both'] as const)
  for (const version of [1, 2])
    test(`a stale verification at version ${version} cannot roll back an accepted edit in ${reader}`, async t => {
      const original = { ...ada, updatedAt: 2 }
      const { figbird, people } = app({ 1: original })
      t.teardown(() => figbird.dispose())
      const detail = figbird.query(figbird.q.people.get(1))
      const list = figbird.query(figbird.q.people.all())
      if (reader !== 'list') t.teardown(detail.subscribe(() => {}))
      if (reader !== 'get') t.teardown(list.subscribe(() => {}))
      await flushTasks()
      const stale = version === 2 ? original : { ...ada, name: 'Old', updatedAt: 1 }
      const saved = { ...ada, name: 'Grace', updatedAt: 3 }
      let gets = 0,
        finds = 0
      Object.assign(people, {
        get: async () => (++gets, stale),
        find: async () => (++finds, { data: [stale], total: 1, limit: 10, skip: 0 }),
        patch: async () => ({ id: 1, name: 'Grace', updatedAt: 3 }),
      })
      await figbird.m.people.patch(
        1,
        { name: 'Grace' },
        { params: { query: { $select: ['id', 'name', 'updatedAt'] } } },
      )
      await flushTasks()
      if (reader !== 'list') t.deepEqual(detail.getSnapshot().data, { ...original, name: 'Grace' })
      if (reader !== 'get') t.deepEqual(list.getSnapshot().data, [{ ...original, name: 'Grace' }])
      // A failed read like any other, so the client's retry setting decides what follows.
      t.is(gets, reader === 'list' ? 0 : 1)
      t.is(finds, reader === 'get' ? 0 : 1)
      const failure = reader === 'list' ? list.getSnapshot().error : detail.getSnapshot().error
      t.regex(failure?.message ?? '', /older row/)
      t.false(figbird.getState().get('people')?.entities.has('1'))
      Object.assign(people, {
        get: async () => saved,
        find: async () => ({ data: [saved], total: 1, limit: 10, skip: 0 }),
      })
      if (reader === 'get') detail.refetch()
      else list.refetch()
      await flushTasks()
      if (reader !== 'list') t.deepEqual(detail.getSnapshot().data, saved)
      if (reader !== 'get') t.deepEqual(list.getSnapshot().data, [saved])
    })

for (const confirmed of [false, true])
  for (const response of ['short', 'id only', 'missing id'] as const)
    test(`ordinary batch keeps complete results alongside ${response} (confirmed=${confirmed})`, async t => {
      const { figbird, people } = app()
      t.teardown(() => figbird.dispose())
      const ref = figbird.query(figbird.q.people.all())
      t.teardown(ref.subscribe(() => {}))
      await flushTasks()
      const inputs = [{ ...ada, name: 'ada' }, peer]
      const reply =
        response === 'short'
          ? [ada]
          : [ada, response === 'id only' ? { id: 2 } : { status: 'active' }]
      Object.assign(people, { create: async () => reply, find: offline })
      const m = confirmed ? figbird.m.people.confirmed : figbird.m.people
      t.deepEqual(await m.create(inputs), reply)
      await flushTasks()
      t.deepEqual(ref.getSnapshot().data, confirmed ? [ada] : [ada, peer])
      t.deepEqual(figbird.getState().get('people')?.entities.get('1'), ada)
      t.false(figbird.getState().get('people')?.entities.has('2'))
      t.is(ref.getSnapshot().error?.message, 'offline')
    })

test('mixed ordinary batch rechecks only the incomplete detail', async t => {
  const { figbird, people } = app()
  t.teardown(() => figbird.dispose())
  const ref = figbird.query(figbird.q.people.all())
  t.teardown(ref.subscribe(() => {}))
  await flushTasks()
  const gate = deferred<void>()
  const reads: number[] = []
  Object.assign(people, {
    create: async () => {
      await gate.promise
      return [ada, { id: 2 }]
    },
    get: async (id: number) => {
      reads.push(id)
      return id === 1 ? ada : peer
    },
    find: offline,
  })
  const write = figbird.m.people.create([{ ...ada, name: 'draft' }, peer])
  for (const id of [1, 2]) t.teardown(figbird.query(figbird.q.people.get(id)).subscribe(() => {}))
  await flushTasks()
  reads.length = 0
  gate.resolve()
  await write
  await flushTasks()
  t.deepEqual(reads, [2])
  t.deepEqual(ref.getSnapshot().data, [ada, peer])
})

for (const batch of [false, true])
  test(`a selected create uses the reply version without exposing its fields (batch=${batch})`, async t => {
    const { figbird, people } = app()
    t.teardown(() => figbird.dispose())
    const list = figbird.query(figbird.q.people.all())
    t.teardown(list.subscribe(() => {}))
    await flushTasks()
    const reply = { id: 1, name: 'computed', updatedAt: 3 }
    const stale = { ...ada, name: 'older', updatedAt: 2 }
    Object.assign(people, {
      create: async () => (batch ? [reply] : reply),
      find: async () => ({ data: [stale], total: 1, limit: 10, skip: 0 }),
    })
    const opts = { params: { query: { $select: ['id', 'name', 'updatedAt'] } } }
    if (batch) await figbird.m.people.create([ada], opts)
    else await figbird.m.people.create(ada, opts)
    await flushTasks()
    t.deepEqual(list.getSnapshot().data, [ada])
    people.emit('patched', stale)
    await flushTasks()
    t.deepEqual(list.getSnapshot().data, [ada])
    const actual = { ...ada, name: 'actual', updatedAt: 3 }
    people.emit('created', actual)
    await flushTasks()
    t.deepEqual(list.getSnapshot().data, [actual])
  })

test('a rejected batch cannot seed another get from an edit that lost its base', async t => {
  const { figbird, people } = app()
  t.teardown(() => figbird.dispose())
  const list = figbird.query(figbird.q.people.all())
  t.teardown(list.subscribe(() => {}))
  await flushTasks()
  const create = deferred<Person[]>(),
    patch = deferred<Person>()
  Object.assign(people, { create: () => create.promise, patch: () => patch.promise })
  const batch = figbird.m.people.create([ada])
  await flushTasks()
  const edit = figbird.m.people.patch(1, { name: 'Grace' })
  await flushTasks()
  t.is(list.getSnapshot().data?.[0]?.name, 'Grace')
  create.reject(new Error('failed'))
  await t.throwsAsync(batch)
  await flushTasks()
  const detail = figbird.query(figbird.q.people.get(1))
  t.teardown(detail.subscribe(() => {}))
  await flushTasks()
  const visible = detail.getSnapshot().data
  const cached = figbird.getState().get('people')?.entities.has('1')
  patch.reject(new Error('failed'))
  await t.throwsAsync(edit)
  await flushTasks()
  t.is(visible, null)
  t.false(cached)
  t.deepEqual(list.getSnapshot().data, [])
})

for (const [first, second] of [
  [3, undefined],
  [undefined, 3],
  [3, 4],
  [4, 3],
] as const)
  test(`partial acknowledgements keep the strongest version (${first} then ${second})`, async t => {
    const original = { ...ada, updatedAt: 2 }
    const { figbird, people } = app({ 1: original })
    t.teardown(() => figbird.dispose())
    const list = figbird.query(figbird.q.people.all())
    t.teardown(list.subscribe(() => {}))
    await flushTasks()
    const rename = { name: 'Grace' }
    const archive = { status: 'archived' }
    const stale = { ...original, updatedAt: Math.max(first ?? 0, second ?? 0) - 1 }
    for (const [data, version] of [
      [rename, first],
      [archive, second],
    ] as const) {
      const reply = { id: 1, ...data, ...(version === undefined ? {} : { updatedAt: version }) }
      Object.assign(people, {
        patch: async () => reply,
        find:
          data === rename ? offline : async () => ({ data: [stale], total: 1, limit: 10, skip: 0 }),
      })
      await figbird.m.people.patch(1, data, { params: { query: { $select: Object.keys(reply) } } })
      await flushTasks()
    }
    t.deepEqual(list.getSnapshot().data, [{ ...original, ...rename, ...archive }])
    t.regex(list.getSnapshot().error?.message ?? '', /older row/)
  })

for (const batch of [false, true])
  test(`a confirmed selected reply guards reads without applying the edit (batch=${batch})`, async t => {
    const original = { ...ada, updatedAt: 1 }
    const { figbird, people } = app(batch ? {} : { 1: original })
    t.teardown(() => figbird.dispose())
    const list = figbird.query(figbird.q.people.all())
    t.teardown(list.subscribe(() => {}))
    await flushTasks()
    const stale = { ...ada, name: 'Stale', updatedAt: 2 }
    const saved = { ...ada, name: 'Grace', updatedAt: 3 }
    const reply = { id: 1, name: 'computed', updatedAt: 3 }
    let reads = 0
    Object.assign(people, {
      create: async () => [reply],
      patch: async () => reply,
      find: async () => (++reads, { data: [stale], total: 1, limit: 10, skip: 0 }),
    })
    const opts = { params: { query: { $select: ['id', 'name', 'updatedAt'] } } }
    if (batch) await figbird.m.people.confirmed.create([{ ...ada, name: 'Grace' }], opts)
    else await figbird.m.people.confirmed.patch(1, { name: 'Grace' }, opts)
    await flushTasks()
    t.deepEqual(list.getSnapshot().data, batch ? [] : [original])
    t.is(reads, 1)
    t.regex(list.getSnapshot().error?.message ?? '', /older row/)
    people.emit(batch ? 'created' : 'patched', saved)
    await flushTasks()
    t.deepEqual(list.getSnapshot().data, [saved])
  })
