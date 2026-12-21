import test from 'ava'
import { createSchema, FeathersAdapter, Figbird, service } from '../lib/index.js'
import { TestClock } from './clock.js'
import { mockFeathers } from './helpers.js'
import { deferred } from './mutation-test-helpers.js'

type Doc = { id: number; authorId: number; title: string; active: boolean }
type Author = { id: number; code: number; active: boolean }
const schema = createSchema({
  services: { docs: service<{ item: Doc }>(), authors: service<{ item: Author }>() },
  relationships: {
    docs: ({ one }) => ({
      author: one({ sourceField: 'authorId', destService: 'authors', destField: 'id' }),
      byCode: one({ sourceField: 'authorId', destService: 'authors', destField: 'code' }),
    }),
  },
})

async function fixture(filter = 'author.active') {
  const a = { id: 1, authorId: 1, title: 'A', active: true }
  const b = { id: 2, authorId: 2, title: 'B', active: true }
  const c = { id: 3, authorId: 3, title: 'C', active: false }
  const feathers = mockFeathers({
    docs: { data: { 1: a, 2: b, 3: c } },
    authors: {
      data: {
        1: { id: 1, code: 3, active: true },
        2: { id: 2, code: 1, active: true },
        3: { id: 3, code: 2, active: false },
      },
    },
  })
  const docs = feathers.service('docs')
  // B passes the local predicate, but the list endpoint omitted it.
  docs.find = async () => {
    docs.counts.find++
    return { total: 1, limit: 100, skip: 0, data: [a] }
  }
  const clock = new TestClock()
  const client = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    clock,
    eventBatchInterval: 0,
    retry: false,
  })
  const list = client.query(client.q.docs.where({ [filter]: true }))
  client.query(client.q.authors).subscribe(() => {})
  list.subscribe(() => {})
  await clock.advance(0)
  for (const id of [2, 3]) client.query(client.q.docs.get(id)).subscribe(() => {})
  await clock.advance(0)
  const ids = () => list.getSnapshot().data?.map(row => row.id)
  return { client, list, ids, docs, authors: feathers.service('authors'), a, c, clock }
}

for (const author of [1, 2, 3]) {
  test(
    'changing author ' + author + ' only moves documents whose match changed, including rollback',
    async t => {
      const { client, list, ids, docs, authors, clock } = await fixture()
      t.teardown(() => client.dispose())
      t.deepEqual(ids(), [1])
      const ack = deferred<Author>()
      authors.patch = () => ack.promise
      const write = client.m.authors.patch(author, { active: author === 3 })
      const rejected = t.throwsAsync(write, { message: 'rejected' })
      await clock.advance(0)
      const expected = author === 1 ? [] : author === 2 ? [1] : [1, 3]
      t.deepEqual(ids(), expected)
      t.is(list.rootMetadata().total, expected.length)
      t.is(docs.counts.find, 1)
      ack.reject(new Error('rejected'))
      await rejected
      await clock.advance(0)
      t.deepEqual(ids(), [1])
      t.is(list.rootMetadata().total, 1)
      if (author === 2) t.is(docs.counts.find, 2, 'the server confirms the omitted row stays out')
    },
  )
}

test('editing one cached document leaves unrelated list membership alone', async t => {
  const { client, ids, docs, a, c } = await fixture('active')
  t.teardown(() => client.dispose())
  t.deepEqual(ids(), [1])
  client.editCacheEntity('docs', 1, { ...a, title: 'edited' })
  t.deepEqual(ids(), [1])
  // Even editing the omitted row itself must not invent a filter transition.
  client.editCacheEntity('docs', 2, { id: 2, authorId: 2, title: 'also edited', active: true })
  t.deepEqual(ids(), [1])
  client.editCacheEntity('docs', 3, { ...c, active: true })
  t.deepEqual(ids(), [1, 3])
  client.editCacheEntity('docs', 3, c)
  t.deepEqual(ids(), [1])
  t.is(docs.counts.find, 1)
})

test('DevTools changes recheck only the affected relationship and undo locally', async t => {
  const { client, ids, docs, list } = await fixture()
  t.teardown(() => client.dispose())
  client.editCacheEntity('authors', 1, { id: 1, code: 3, active: false })
  t.deepEqual(ids(), [])
  client.editCacheEntity('authors', 1, { id: 1, code: 3, active: true })
  t.deepEqual(ids(), [1])
  t.is(list.rootMetadata().total, 1)
  t.is(docs.counts.find, 1)
})

test('a related edit follows the destination field when it differs from the id', async t => {
  const { client, ids, docs } = await fixture('byCode.active')
  t.teardown(() => client.dispose())
  // Author 2 has code 1. Document 3 also matches, but the list omitted it.
  client.editCacheEntity('authors', 2, { id: 2, code: 1, active: false })
  t.deepEqual(ids(), [])
  client.editCacheEntity('authors', 2, { id: 2, code: 1, active: true })
  t.deepEqual(ids(), [1])
  t.is(docs.counts.find, 1)
})

for (const rejected of [true, false]) {
  for (const via of ['author', 'document']) {
    test(
      'an omitted row stays out during an edit to ' + via + ', rejected=' + rejected,
      async t => {
        const { client, ids, list, docs, authors, clock } = await fixture(
          via === 'author' ? 'author.active' : 'active',
        )
        t.teardown(() => client.dispose())
        t.deepEqual(ids(), [1])
        const answers: number[][] = []
        t.teardown(
          list.subscribe(state => {
            if (state.status === 'success') answers.push(state.data.map(doc => doc.id))
          }),
        )
        const gate = deferred<void>()
        authors.patch = async () => {
          await gate.promise
          return { id: 2, code: 1, active: true }
        }
        docs.patch = async () => {
          await gate.promise
          return { id: 2, authorId: 2, title: 'B', active: true }
        }
        const write =
          via === 'author'
            ? client.m.authors.patch(2, { active: false })
            : client.m.docs.patch(2, { active: false })
        await clock.advance(0)
        t.deepEqual(ids(), [1])
        if (rejected) {
          gate.reject(new Error('rejected'))
          await t.throwsAsync(write, { message: 'rejected' })
        } else {
          gate.resolve()
          await write
        }
        await clock.advance(10_000)
        for (const answer of answers) t.deepEqual(answer, [1])
        t.deepEqual({ ids: ids(), total: list.rootMetadata().total }, { ids: [1], total: 1 })
      },
    )
  }
}

for (const via of ['author', 'document']) {
  for (const rejected of [true, false]) {
    test(`restore a hidden member before revalidation, via=${via}, rejected=${rejected}`, async t => {
      const { client, list, ids, authors, docs, a, clock } = await fixture(
        via === 'author' ? 'author.active' : 'active',
      )
      t.teardown(() => client.dispose())
      const gate = deferred<void>()
      const read = deferred<void>()
      const find = docs.find.bind(docs)
      docs.find = async params => {
        await read.promise
        return find(params)
      }
      authors.patch = async () => {
        await gate.promise
        return { id: 1, code: 3, active: true }
      }
      docs.patch = async () => {
        await gate.promise
        return a
      }
      const write =
        via === 'author'
          ? client.m.authors.patch(1, { active: false })
          : client.m.docs.patch(1, { active: false })
      await clock.advance(0)
      t.deepEqual(ids(), [])
      t.is(list.rootMetadata().total, 0)
      if (rejected) {
        gate.reject(new Error('rejected'))
        await t.throwsAsync(write, { message: 'rejected' })
      } else {
        gate.resolve()
        await write
      }
      await clock.advance(0)
      t.deepEqual(ids(), [1])
      t.is(list.rootMetadata().total, 1)
      read.resolve()
      await clock.advance(10_000)
      t.deepEqual(ids(), [1])
      t.is(list.rootMetadata().total, 1)
    })
  }
}

test('refetching while an omitted record is being renamed cannot introduce it', async t => {
  const { client, list, ids, docs, clock } = await fixture('active')
  t.teardown(() => client.dispose())
  const gate = deferred<Doc>()
  docs.patch = () => gate.promise
  const write = client.m.docs.patch(2, { title: 'edited' })
  await clock.advance(0)
  t.deepEqual(ids(), [1])
  list.refetch()
  await clock.advance(0)
  t.deepEqual(ids(), [1])
  gate.reject(new Error('rejected'))
  await t.throwsAsync(write, { message: 'rejected' })
  await clock.advance(10_000)
  t.deepEqual(ids(), [1])
})

test('a new list answer supersedes the membership before a pending edit', async t => {
  const { client, list, ids, docs, clock } = await fixture('active')
  t.teardown(() => client.dispose())
  const gate = deferred<Doc>()
  docs.patch = () => gate.promise
  const write = client.m.docs.patch(1, { active: false })
  await clock.advance(0)
  t.deepEqual(ids(), [])
  docs.find = async () => ({ total: 0, limit: 100, skip: 0, data: [] })
  list.refetch()
  await clock.advance(0)
  const answers: number[][] = []
  t.teardown(
    list.subscribe(state => {
      if (state.status === 'success') answers.push(state.data.map(row => row.id))
    }),
  )
  gate.reject(new Error('rejected'))
  await t.throwsAsync(write, { message: 'rejected' })
  await clock.advance(10_000)
  for (const answer of answers) t.deepEqual(answer, [])
  t.deepEqual(ids(), [])
})

test('rollback restores multiple related rows in server order even when details loaded in reverse', async t => {
  const { client, list, ids, authors, docs, a, clock } = await fixture()
  t.teardown(() => client.dispose())
  const rows = [{ ...a, id: 3 }, a, { ...a, id: 2, authorId: 2 }]
  docs.find = async () => ({ data: rows, total: 3, limit: 100, skip: 0 })
  list.refetch()
  await clock.advance(0)
  t.deepEqual(ids(), [3, 1, 2])
  const gate = deferred<Author>()
  authors.patch = () => gate.promise
  const write = client.m.authors.patch(1, { active: false })
  await clock.advance(0)
  t.deepEqual(ids(), [2])
  gate.reject(new Error('rejected'))
  await t.throwsAsync(write, { message: 'rejected' })
  await clock.advance(0)
  t.deepEqual(ids(), [3, 1, 2])
  t.is(list.rootMetadata().total, 3)
})

test('a related rollback restores an acknowledged create to the list that hid it', async t => {
  const { client, ids, docs, authors, clock, a } = await fixture()
  t.teardown(() => client.dispose())
  const draft = { ...a, id: 4 }
  const rename = deferred<Doc>()
  const toggle = deferred<Author>()
  authors.patch = () => toggle.promise
  Object.assign(docs, {
    create: async () => draft,
    patch: () => rename.promise,
    find: async () => {
      throw new Error('offline')
    },
  })
  await client.m.docs.create(draft, { params: { query: { $select: ['id'] } } })
  await clock.advance(0)
  t.deepEqual(ids(), [1, 4])
  const edit = client.m.docs.patch(4, { title: 'edit' })
  const hide = client.m.authors.patch(1, { active: false })
  await clock.advance(0)
  t.deepEqual(ids(), [])
  toggle.reject(new Error('rejected'))
  await t.throwsAsync(hide)
  await clock.advance(0)
  const restored = ids()
  rename.reject(new Error('rejected'))
  await t.throwsAsync(edit)
  await clock.advance(0)
  t.deepEqual(restored, [1, 4])
  t.deepEqual(ids(), [1, 4])
})
