import { EventEmitter } from 'node:events'
import test from 'ava'
import { createSchema, FeathersAdapter, Figbird, service } from '../lib/index.js'
import { MAX_FETCH_JOURNAL_EVENTS } from '../lib/core/fetchRebase.js'
import { TestClock } from './clock.js'
import { mockFeathers } from './helpers.js'
import { deferred } from './mutation-test-helpers.js'

type Row = { id: number; active: boolean; rank: number; title: string; updatedAt: number }
const schema = createSchema({ services: { items: service<{ item: Row }>() } })
const row = (id: number): Row => ({ id, active: true, rank: id, title: 'old', updatedAt: 1 })
function fixture(t: { teardown(fn: () => void): void }) {
  const f = mockFeathers(
    { items: { data: { 1: row(1), 2: row(2), 3: row(3), 4: row(4) } } },
    { queryAwareFind: true },
  )
  const items = f.service('items')
  const clock = new TestClock()
  const io = new EventEmitter()
  const client = new Figbird({
    schema,
    adapter: new FeathersAdapter(Object.assign(f, { io })),
    clock,
    reconnectJitter: 0,
  })
  t.teardown(() => client.dispose())
  const q = client.q.items.where({ active: true }).orderBy('rank')
  const page = client.query(q.limit(2))
  return { client, clock, items, page, q, io }
}

// Compare the page against a fresh server answer after every pair of edits,
// including changes that swap positions or cross the filter together.
const edits = {
  rename: (id: number) => ({ ...row(id), title: 'new', updatedAt: 2 }),
  promote: (id: number) => ({ ...row(id), rank: -id, updatedAt: 2 }),
  demote: (id: number) => ({ ...row(id), rank: 10 + id, updatedAt: 2 }),
  hide: (id: number) => ({ ...row(id), active: false, updatedAt: 2 }),
}

for (const source of ['sibling .all()', 'realtime batch'] as const) {
  for (const reverse of [false, true]) {
    test(`${source} updates a sorted page in ${reverse ? 'descending' : 'ascending'} ID order`, async t => {
      for (const [a, editA] of Object.entries(edits)) {
        for (const [b, editB] of Object.entries(edits)) {
          const { client, clock, items, page } = fixture(t)
          page.subscribe(() => {})
          await clock.advance(0)
          t.deepEqual(page.getSnapshot().data, [row(1), row(2)])
          const first = editA(1)
          const second = editB(2)
          const active = [first, second, row(3), row(4)]
            .filter(r => r.active)
            .sort((x, y) => x.rank - y.rank)
          items.data[1] = first
          items.data[2] = second
          if (source === 'sibling .all()') {
            client
              .query(client.q.items.orderBy('id', reverse ? 'desc' : 'asc').all())
              .subscribe(() => {})
          } else {
            for (const item of reverse ? [second, first] : [first, second])
              items.emit('patched', item)
          }
          await clock.advance(10_000)
          const label = 'row 1 ' + a + ', row 2 ' + b
          t.deepEqual(page.getSnapshot().data, active.slice(0, 2), label)
          t.is(page.rootMetadata().total, active.length, label)
          const reads = source === 'sibling .all()' ? 2 : 1
          t.is(items.counts.find, reads + Number(a !== 'rename' || b !== 'rename'), label)
        }
      }
    })
  }
}

for (const cached of [false, true]) {
  test(`ID-only removal repairs pages and totals, cached=${cached}`, async t => {
    const { client, clock, items, q, page } = fixture(t)
    const offset = client.query(q.skip(2).limit(2))
    const count = client.query(q.limit(0))
    // Leave page one unloaded so only the detail can supply the previous row.
    offset.subscribe(() => {})
    count.subscribe(() => {})
    await clock.advance(0)
    if (cached) {
      const detail = client.query(client.q.items.get(1))
      detail.subscribe(() => {})
      await clock.advance(0)
      t.is(detail.getSnapshot().data?.active, true)
    }
    t.deepEqual(offset.getSnapshot().data, [row(3), row(4)])
    delete items.data[1]
    items.emit('removed', { id: 1 })
    await clock.advance(10_000)
    t.deepEqual(offset.getSnapshot().data, [row(4)])
    t.is(offset.rootMetadata().total, 3)
    t.is(count.rootMetadata().total, 3)
    page.subscribe(() => {})
    await clock.advance(0)
    t.deepEqual(page.getSnapshot().data, [row(2), row(3)])
    delete items.data[4]
    items.emit('removed', { id: 4 })
    await clock.advance(10_000)
    t.is(page.rootMetadata().total, 2)
  })
}

for (const method of ['update', 'patch'] as const) {
  test(`an optimistic ${method} of an uncached row changes its rank without increasing total`, async t => {
    const { client, clock, page } = fixture(t)
    page.subscribe(() => {})
    await clock.advance(0)
    t.is(page.rootMetadata().total, 4)
    await client.m.items[method](3, { ...row(3), rank: 0, updatedAt: 2 })
    await clock.advance(10_000)
    t.deepEqual(
      page.getSnapshot().data?.map(r => r.id),
      [3, 1],
    )
    t.is(page.rootMetadata().total, 4)
  })
}

const removals = [
  'realtime',
  'ID only',
  'optimistic',
  'confirmed',
  'verified omission',
  'service refresh',
] as const
for (const source of removals) {
  for (const filtered of [false, true]) {
    test(`a deletion learned via ${source} repairs pages and counts, filtered=${filtered}`, async t => {
      for (const id of [1, 2, 3, 4]) {
        const { client, clock, items, q } = fixture(t)
        const all = client.query(client.q.items.all())
        const ordered = filtered ? q : client.q.items.orderBy('rank')
        const page = client.query(ordered.limit(2))
        const offset = client.query(ordered.skip(2).limit(2))
        const count = client.query(ordered.limit(0))
        all.subscribe(() => {})
        await clock.advance(0)
        for (const ref of [page, offset, count]) ref.subscribe(() => {})
        await clock.advance(0)
        t.deepEqual(offset.getSnapshot().data, [row(3), row(4)])
        t.is(count.rootMetadata().total, 4)

        if (source === 'optimistic') await client.m.items.remove(id)
        else if (source === 'confirmed') await client.m.items.confirmed.remove(id)
        else {
          delete items.data[id]
          if (source === 'realtime') items.emit('removed', row(id))
          if (source === 'ID only') items.emit('removed', { id })
          if (source === 'verified omission') all.refetch()
          if (source === 'service refresh') client.refetch('items')
        }
        await clock.advance(10_000)

        const remaining = [1, 2, 3, 4].filter(key => key !== id).map(row)
        const label = `removed id ${id}`
        t.deepEqual(all.getSnapshot().data, remaining, label)
        t.deepEqual(page.getSnapshot().data, remaining.slice(0, 2), label)
        t.deepEqual(offset.getSnapshot().data, remaining.slice(2), label)
        for (const ref of [all, page, offset, count])
          t.is(ref.rootMetadata().total, remaining.length, label)
      }
    })
  }
}

test('an omission verifies absence even when the last cached row failed the filter', async t => {
  const { client, clock, items, q } = fixture(t)
  items.data[1] = { ...row(1), active: false }
  const all = client.query(client.q.items.all())
  all.subscribe(() => {})
  await clock.advance(0)
  // The server counts a newer version before the client sees its fields.
  items.data[1] = { ...row(1), updatedAt: 2 }
  const offset = client.query(q.skip(2).limit(2))
  const count = client.query(q.limit(0))
  offset.subscribe(() => {})
  count.subscribe(() => {})
  await clock.advance(0)
  t.is(count.rootMetadata().total, 4)
  t.deepEqual(offset.getSnapshot().data, [row(3), row(4)])

  delete items.data[1]
  all.refetch()
  await clock.advance(10_000)
  t.is(count.rootMetadata().total, 3)
  t.deepEqual(offset.getSnapshot().data, [row(4)])
})

test('only verified deletions refresh a sibling that refetches on events', async t => {
  const { client, clock, items, q } = fixture(t)
  const all = client.queryDesc(
    { serviceName: 'items', method: 'find' },
    { allPages: true, realtime: 'refetch' },
  )
  const count = client.queryDesc(
    { serviceName: 'items', method: 'find', params: { query: { $limit: 0 } } },
    { realtime: 'refetch' },
  )
  const frozen = client.query(q.limit(0).snapshot())
  all.subscribe(() => {})
  await clock.advance(0)
  count.subscribe(() => {})
  frozen.subscribe(() => {})
  await clock.advance(0)
  t.is(count.getSnapshot()?.meta.total, 4)
  const before = items.counts.find
  items.data[1] = edits.rename(1)
  all.refetch()
  await clock.advance(10_000)
  t.is(items.counts.find, before + 1)

  delete items.data[1]
  all.refetch()
  await clock.advance(10_000)
  t.is(count.getSnapshot()?.meta.total, 3)
  t.is(frozen.rootMetadata().total, 4)
  // One complete read, its verification lookup and one count refresh.
  t.is(items.counts.find, before + 4)
})

for (const cached of [false, true]) {
  for (const optimistic of [false, true]) {
    for (const method of ['patch', 'update'] as const) {
      for (const echo of [false, true]) {
        test(`removal beats a late ${method} acknowledgement, cached=${cached}, optimistic=${optimistic}, echo=${echo}`, async t => {
          const { client, clock, items, q } = fixture(t)
          items.data[1] = { ...row(1), active: false }
          const list = client.query(q.all())
          list.subscribe(() => {})
          if (cached) client.query(client.q.items.get(1)).subscribe(() => {})
          await clock.advance(0)
          const remaining = [row(2), row(3), row(4)]
          t.deepEqual(list.getSnapshot().data, remaining)

          const saved = { ...row(1), updatedAt: 2 }
          const ack = deferred<Row>()
          const writer = optimistic ? client.m.items : client.m.items.confirmed
          items[method] = () => {
            items.data[1] = saved
            if (echo) items.emit(method === 'patch' ? 'patched' : 'updated', saved)
            return ack.promise
          }
          const write =
            method === 'patch' ? writer.patch(1, { active: true }) : writer.update(1, saved)
          await clock.advance(0)
          t.is(items.data[1], saved)
          // Another client deletes the saved version before we receive the reply.
          delete items.data[1]
          items.emit('removed', saved)
          await clock.advance(250)
          ack.resolve(saved)
          await write
          await clock.advance(10_000)
          t.deepEqual(list.getSnapshot().data, remaining)
          t.is(list.rootMetadata().total, remaining.length)
        })
      }
    }
  }

  for (const mode of ['page', 'all'] as const) {
    for (const action of ['rename', 'demote', 'hide', 'same timestamp', 'return'] as const) {
      test(`a newer detail overtakes a cold filtered ${mode}, action=${action}, cached=${cached}`, async t => {
        const { client, clock, items, q, page } = fixture(t)
        const detail = client.query(client.q.items.get(1))
        if (cached) {
          detail.subscribe(() => {})
          await clock.advance(0)
          t.deepEqual(detail.getSnapshot().data, row(1))
        }
        const gate = deferred<void>()
        const refill = deferred<void>()
        const find = items.find.bind(items)
        items.find = async params => {
          const snapshot = await find(params)
          await (items.counts.find === 1 ? gate.promise : refill.promise)
          return snapshot
        }
        const list = mode === 'page' ? page : client.query(q.all())
        const answers: { ids: number[]; total: number | undefined }[] = []
        list.subscribe(state => {
          if (state.status === 'success') {
            answers.push({ ids: state.data.map(r => r.id), total: list.rootMetadata().total })
          }
        })
        await clock.advance(0)
        t.is(items.counts.find, 1)
        const first =
          action === 'same timestamp'
            ? { ...row(1), active: false }
            : action === 'return'
              ? edits.hide(1)
              : edits[action](1)
        items.data[1] = first
        if (cached) detail.refetch()
        else detail.subscribe(() => {})
        await clock.advance(0)
        t.deepEqual(detail.getSnapshot().data, first)
        // Two reads can see a row leave and reenter before the list arrives.
        const changed = action === 'return' ? { ...edits.rename(1), updatedAt: 3 } : first
        if (action === 'return') {
          items.data[1] = changed
          detail.refetch()
          await clock.advance(0)
          t.deepEqual(detail.getSnapshot().data, changed)
        }
        gate.resolve()
        await clock.advance(1_000)
        if (action === 'demote') {
          // Only the complete result can prove the new order without the refill.
          if (mode === 'all') t.deepEqual(answers[0], { ids: [2, 3, 4, 1], total: 4 })
          else t.deepEqual(answers, [])
        }
        refill.resolve()
        await clock.advance(10_000)
        // The list can safely use a newer title without another request.
        t.is(items.counts.find, action === 'rename' || action === 'return' ? 1 : 2)
        t.true(answers.length > 0)
        const active = [changed, row(2), row(3), row(4)]
          .filter(r => r.active)
          .sort((a, b) => a.rank - b.rank)
        const expected = mode === 'page' ? active.slice(0, 2) : active
        for (const answer of answers)
          t.deepEqual(answer, { ids: expected.map(r => r.id), total: active.length })
        t.deepEqual(list.getSnapshot().data, expected)
      })
    }
  }
}

test('a large sibling refresh does not force a second page request', async t => {
  const { client, items, clock, q, page } = fixture(t)
  const size = MAX_FETCH_JOURNAL_EVENTS + 1
  const many = client.query(q.limit(size))
  for (let id = 1; id <= size; id++) items.data[id] = row(id)
  many.subscribe(() => {})
  await clock.advance(0)
  t.is(many.getSnapshot().data?.length, size)

  const release = deferred<void>()
  const find = items.find.bind(items)
  items.find = async params => {
    const result = await find(params)
    if (params?.query?.$limit === 2) await release.promise
    return result
  }
  page.subscribe(() => {})
  await clock.advance(0)
  for (let id = 1; id <= size; id++) items.data[id] = edits.rename(id)
  many.refetch()
  await clock.advance(0)
  t.deepEqual(many.getSnapshot().data?.at(-1), edits.rename(size))
  release.resolve()
  await clock.advance(10_000)
  t.deepEqual(page.getSnapshot().data, [edits.rename(1), edits.rename(2)])
  t.is(items.counts.find, 3, 'two large reads and one page')
})

for (const source of ['cold detail', 'warm detail', 'unchanged detail', 'realtime'] as const) {
  for (const shape of ['computed', 'selected'] as const) {
    test(`${shape} fields keep their server format (${source})`, async t => {
      const { client, items, clock, q } = fixture(t)
      const detail = client.query(client.q.items.get(1))
      const cached = source === 'warm detail' || source === 'unchanged detail'
      if (cached) {
        detail.subscribe(() => {})
        await clock.advance(0)
      }
      const release = deferred<void>()
      const refresh = deferred<void>()
      const find = items.find.bind(items)
      items.find = async params => {
        const result = await find(params)
        const data = result.data.map(item =>
          shape === 'computed'
            ? { ...item, label: 'formatted ' + item.title }
            : { id: item.id!, title: 'formatted ' + item.title },
        )
        await (items.counts.find === 1 ? release.promise : refresh.promise)
        return { ...result, data }
      }
      const base = q.limit(1).server()
      const list = client.query(
        shape === 'computed' ? base : base.where({ $select: ['id', 'title'] }),
      )
      const published: unknown[] = []
      list.subscribe(state => {
        if (state.status === 'success') published.push(state.data)
      })
      await clock.advance(0)
      t.is(items.counts.find, 1)
      const changed = source !== 'unchanged detail'
      const current = changed ? edits.rename(1) : row(1)
      items.data[1] = current
      if (source === 'realtime') {
        items.emit('patched', current)
        await clock.advance(250)
      } else {
        if (cached) detail.refetch()
        else detail.subscribe(() => {})
        await clock.advance(0)
        t.deepEqual(detail.getSnapshot().data, current)
      }
      const formatted = (item: Row) =>
        shape === 'computed'
          ? { ...item, label: 'formatted ' + item.title }
          : { id: 1, title: 'formatted ' + item.title }
      // Repeated changes must not keep the first server answer from ever appearing.
      release.resolve()
      await clock.advance(1_000)
      t.true(published.length > 0)
      for (const answer of published) t.deepEqual(answer, [formatted(row(1))])
      refresh.resolve()
      await clock.advance(10_000)
      t.deepEqual(list.getSnapshot().data, [formatted(current)])
      t.is(items.counts.find, changed ? 2 : 1)
    })
  }
}

for (const active of [false, true]) {
  for (const acrossServices of [false, true]) {
    test(`transaction rollback restores both predicates, active=${active}, acrossServices=${acrossServices}`, async t => {
      const doc = { id: 1, authorId: 1, reviewerId: 2 }
      const schema = createSchema({
        services: {
          docs: service<{ item: typeof doc }>(),
          authors: service<{ item: { id: number; active: boolean } }>(),
          reviewers: service<{ item: { id: number; active: boolean } }>(),
        },
        relationships: {
          docs: ({ one }) => ({
            author: one({ sourceField: 'authorId', destService: 'authors', destField: 'id' }),
            reviewer: one({
              sourceField: 'reviewerId',
              destService: acrossServices ? 'reviewers' : 'authors',
              destField: 'id',
            }),
          }),
        },
      })
      const f = mockFeathers({
        docs: { data: { 1: doc } },
        authors: { data: { 1: { id: 1, active }, 2: { id: 2, active } } },
        reviewers: { data: { 2: { id: 2, active } } },
      })
      const docs = f.service('docs')
      const original = active ? [doc] : []
      docs.find = async () => ({ total: original.length, limit: 100, skip: 0, data: original })
      const clock = new TestClock()
      const adapter = new FeathersAdapter(f)
      const gate = deferred<never>()
      adapter.transaction = () => gate.promise
      const client = new Figbird({ schema, adapter, clock })
      t.teardown(() => client.dispose())
      const list = client.query(
        client.q.docs.where({ 'author.active': true, 'reviewer.active': true }),
      )
      const authors = client.query(client.q.authors)
      authors.subscribe(() => {})
      const reviewers = acrossServices ? client.query(client.q.reviewers) : authors
      if (acrossServices) reviewers.subscribe(() => {})
      list.subscribe(() => {})
      await clock.advance(0)
      client.query(client.q.docs.get(1)).subscribe(() => {})
      await clock.advance(0)
      t.deepEqual(list.getSnapshot().data, original)
      const tx = client.transaction(tx => {
        tx.m.authors.patch(1, { active: !active })
        const reviewer = acrossServices ? tx.m.reviewers : tx.m.authors
        reviewer.patch(2, { active: !active })
      })
      const rejected = t.throwsAsync(tx, { message: 'rejected' })
      await clock.advance(0)
      t.deepEqual(list.getSnapshot().data, active ? [] : [doc])
      t.is(list.rootMetadata().total, active ? 0 : 1)
      gate.reject(new Error('rejected'))
      await rejected
      await clock.advance(10_000)
      t.is(authors.getSnapshot().data?.[0]?.active, active)
      t.is(reviewers.getSnapshot().data?.find(person => person.id === 2)?.active, active)
      t.deepEqual(list.getSnapshot().data, original)
      t.is(list.rootMetadata().total, original.length)
    })
  }
}

for (const queued of [false, true]) {
  test('patch promotes an unseen row, second write queued = ' + queued, async t => {
    const { client, clock, page, items } = fixture(t)
    page.subscribe(() => {})
    await clock.advance(0)
    t.is(page.rootMetadata().total, 4)
    const first = { ...row(3), rank: 0, updatedAt: 2 }
    const second = { ...first, title: 'edit', updatedAt: 3 }
    const a = deferred<Row>()
    const b = deferred<Row>()
    let calls = 0
    items.patch = () => (++calls === 1 ? a.promise : b.promise)
    const promote = client.m.items.patch(3, { rank: 0 })
    const rename = queued ? client.m.items.patch(3, { title: 'edit' }) : undefined
    await clock.advance(0)
    items.data[3] = first
    a.resolve(first)
    await promote
    if (queued) {
      items.data[3] = second
      b.resolve(second)
      await rename
    }
    // Both socket echoes arrive after the replies.
    items.emit('patched', first)
    if (queued) items.emit('patched', second)
    await clock.advance(10_000)
    t.deepEqual(
      page.getSnapshot().data?.map(r => r.id),
      [3, 1],
    )
    t.is(page.rootMetadata().total, 4)
  })
}

// Compare each published answer, including counts and later pages, against
// a fresh sort of the server rows. A second request must be automatic.
for (const source of ['get', 'find by ID', 'limited find by ID']) {
  for (const notify of [false, true]) {
    test(`a ${source} overtakes a page, including changes outside its bounds, event=${notify}`, async t => {
      for (const [skip, limit] of [
        [0, 0],
        [0, 2],
        [2, 2],
        [0, 10],
      ] as const) {
        for (const [id, initial, next] of [
          [1, false, row(1)],
          [1, false, edits.demote(1)],
          [4, true, edits.hide(4)],
          [1, true, edits.demote(1)],
          [4, true, edits.promote(4)],
        ] as const) {
          const { client, clock, items, q } = fixture(t)
          items.data[id] = { ...row(id), active: initial }
          const list = client.query(q.skip(skip).limit(limit))
          const gate = deferred<void>()
          const find = items.find.bind(items)
          items.find = async params => {
            const snapshot = await find(params)
            if (items.counts.find === 1) await gate.promise
            return snapshot
          }
          const answers: unknown[] = []
          list.subscribe(state => {
            if (state.status === 'success')
              answers.push({ ids: state.data.map(r => r.id), total: list.rootMetadata().total })
          })
          await clock.advance(0)
          t.is(items.counts.find, 1)
          const current = { ...next, updatedAt: 2 }
          items.data[id] = current
          if (source === 'get') client.query(client.q.items.get(id)).subscribe(() => {})
          else if (source === 'find by ID')
            client.query(client.q.items.where({ id }).all()).subscribe(() => {})
          else client.query(client.q.items.where({ id }).limit(1)).subscribe(() => {})
          await clock.advance(0)
          if (notify) {
            items.emit('patched', current)
            await clock.advance(250)
          }
          gate.resolve()
          await clock.advance(10000)
          const active = [1, 2, 3, 4]
            .map(n => (n === id ? current : row(n)))
            .filter(r => r.active)
            .sort((a, b) => a.rank - b.rank)
          const expected = {
            ids: active.slice(skip, skip + limit).map(r => r.id),
            total: active.length,
          }
          const label = JSON.stringify({ skip, limit, id, initial, current })
          t.true(answers.length > 0, label)
          for (const answer of answers) t.deepEqual(answer, expected, label)
          client.dispose()
        }
      }
    })
  }
}

for (const another of [false, true]) {
  test('a membership check responds only to new evidence, another detail=' + another, async t => {
    const { client, clock, page, items } = fixture(t)
    for (const id of [1, 2]) items.data[id] = { ...row(id), active: false }
    const gate = deferred<void>()
    const refill = deferred<void>()
    const find = items.find.bind(items)
    items.find = async params => {
      const snapshot = await find(params)
      await (items.counts.find === 1 ? gate.promise : refill.promise)
      return snapshot
    }
    page.subscribe(() => {})
    await clock.advance(0)
    async function discover(id: number) {
      items.data[id] = { ...row(id), updatedAt: 2 }
      client.query(client.q.items.get(id)).subscribe(() => {})
      await clock.advance(0)
    }
    await discover(1)
    // A hidden server filter can legitimately keep the first detail out.
    if (!another) items.data[1] = { ...row(1), active: false }
    gate.resolve()
    await clock.advance(10000)
    t.is(items.counts.find, 2)
    if (another) await discover(2)
    refill.resolve()
    await clock.advance(10000)
    t.is(items.counts.find, another ? 3 : 2)
    t.deepEqual(
      page.getSnapshot().data?.map(item => item.id),
      another ? [1, 2] : [3, 4],
    )
    t.is(page.rootMetadata().total, another ? 4 : 2)
  })
}

test('an older event cannot undo a more recent detail during list loading', async t => {
  const { client, clock, items, q } = fixture(t)
  const gate = deferred<void>()
  const refill = deferred<void>()
  const find = items.find.bind(items)
  items.find = async params => {
    const snapshot = await find(params)
    await (items.counts.find === 1 ? gate.promise : refill.promise)
    return snapshot
  }
  const all = client.query(q.all())
  const published: number[][] = []
  all.subscribe(state => {
    if (state.status === 'success') published.push(state.data.map(r => r.id))
  })
  await clock.advance(0)
  items.data[1] = edits.hide(1)
  items.emit('patched', items.data[1])
  await clock.advance(250)
  items.data[1] = { ...row(1), updatedAt: 3 }
  const detail = client.query(client.q.items.get(1))
  detail.subscribe(() => {})
  await clock.advance(0)
  if (detail.getSnapshot().data?.updatedAt !== 3) detail.refetch()
  await clock.advance(0)
  t.deepEqual(detail.getSnapshot().data, items.data[1])
  gate.resolve()
  await clock.advance(1000)
  refill.resolve()
  await clock.advance(10_000)
  t.deepEqual(
    all.getSnapshot().data?.map(r => r.id),
    [1, 2, 3, 4],
  )
  for (const ids of published) t.deepEqual(ids, [1, 2, 3, 4])
})

for (const mode of ['page', 'all', 'all with reorder']) {
  test('a single lagging find after a newer detail, ' + mode, async t => {
    const { client, clock, items, q, page } = fixture(t)
    items.data[1] = edits.hide(1)
    const detail = client.query(client.q.items.get(1))
    detail.subscribe(() => {})
    await clock.advance(0)
    t.deepEqual(detail.getSnapshot().data, edits.hide(1))
    const gate = deferred<void>()
    const find = items.find.bind(items)
    items.find = async params => {
      const snapshot = await find(params)
      await gate.promise
      return snapshot
    }
    // Only the first response comes from an older snapshot.
    items.data[1] = row(1)
    const list = mode === 'page' ? page : client.query(q.all())
    list.subscribe(() => {})
    await clock.advance(0)
    items.data[1] = edits.hide(1)
    if (mode === 'all with reorder') {
      items.data[2] = edits.demote(2)
      client.query(client.q.items.get(2)).subscribe(() => {})
      await clock.advance(0)
    }
    gate.resolve()
    await clock.advance(10_000)
    const expected = mode === 'page' ? [2, 3] : mode === 'all' ? [2, 3, 4] : [3, 4, 2]
    t.deepEqual(
      { ids: list.getSnapshot().data?.map(r => r.id), total: list.rootMetadata().total },
      { ids: expected, total: 3 },
    )
  })
}

test('a row after the last result can fill a short offset page', async t => {
  const { client, clock, items, q } = fixture(t)
  items.data[4] = edits.hide(4)
  const list = client.query(q.skip(2).limit(3))
  const gate = deferred<void>()
  const find = items.find.bind(items)
  items.find = async params => {
    const snapshot = await find(params)
    if (items.counts.find === 1) await gate.promise
    return snapshot
  }
  list.subscribe(() => {})
  await clock.advance(0)
  items.data[4] = { ...row(4), updatedAt: 3 }
  client.query(client.q.items.where({ id: 4 }).limit(1)).subscribe(() => {})
  await clock.advance(0)
  gate.resolve()
  await clock.advance(10000)
  t.deepEqual(
    list.getSnapshot().data?.map(item => item.id),
    [3, 4],
  )
  t.is(list.rootMetadata().total, 4)
})

test('a superseded verification does not consume the next check for a lagging endpoint', async t => {
  const { client, clock, items, page } = fixture(t)
  items.data[1] = edits.hide(1)
  client.query(client.q.items.get(1)).subscribe(() => {})
  await clock.advance(0)
  const gate = deferred<void>()
  const find = items.find.bind(items)
  items.find = async params => {
    const lagging = items.counts.find === 0 || items.counts.find === 2
    items.data[1] = lagging ? row(1) : edits.hide(1)
    const snapshot = await find(params)
    if (items.counts.find === 2) await gate.promise
    return snapshot
  }
  page.subscribe(() => {})
  await clock.advance(0)
  t.is(items.counts.find, 2)
  items.data[2] = edits.hide(2)
  client.query(client.q.items.get(2)).subscribe(() => {})
  await clock.advance(0)
  gate.resolve()
  await clock.advance(10000)
  t.is(items.counts.find, 4)
  t.deepEqual(page.getSnapshot().data, [row(3), row(4)])
  t.is(page.getSnapshot().error, null)
})

for (const queued of [false, true]) {
  test(
    'a detail arriving mid-patch cannot introduce an omitted member, queued=' + queued,
    async t => {
      const { client, clock, items, q } = fixture(t)
      const list = client.query(q.all())
      items.find = async () => ({ total: 2, skip: 0, limit: 10, data: [row(1), row(2)] })
      const answers: number[][] = []
      list.subscribe(state => {
        if (state.status === 'success') answers.push(state.data.map(item => item.id))
      })
      await clock.advance(0)
      const gate = deferred<void>()
      items.patch = async (_id, data) => {
        await gate.promise
        return { ...row(3), ...data, updatedAt: 2 }
      }
      const first = client.m.items.patch(3, { title: 'new' })
      const second = queued ? client.m.items.patch(3, { title: 'another' }) : undefined
      await clock.advance(0)
      client.query(client.q.items.get(3)).subscribe(() => {})
      await clock.advance(0)
      gate.resolve()
      await Promise.all([first, second])
      await clock.advance(10000)
      t.true(answers.length > 0)
      for (const ids of answers) t.deepEqual(ids, [1, 2])
      t.is(list.rootMetadata().total, 2)
    },
  )
}

for (const refresh of ['reconnect', 'service', 'list']) {
  test(`a ${refresh} refresh overtakes buffered events and verifies conflicting late events`, async t => {
    for (const type of ['created', 'patched', 'removed'] as const) {
      for (const late of [false, true]) {
        // A first-ever creation arriving after the read has no older row
        // against which to detect a conflict.
        if (late && type === 'created') continue
        const { client, clock, items, q, io } = fixture(t)
        if (type === 'created') delete items.data[1]
        const list = client.query(q.all())
        list.subscribe(() => {})
        await clock.advance(0)
        const previous = edits.rename(1)
        if (!late) items.emit(type, previous)
        // The endpoint is already one change ahead of the event.
        const present = type === 'removed'
        items.data[1] = { ...row(1), updatedAt: 3, active: present }
        if (refresh === 'reconnect') io.emit('reconnect')
        else if (refresh === 'service') client.refetch('items')
        else list.refetch()
        await clock.advance(0)
        if (late) items.emit(type, previous)
        await clock.advance(10000)
        const expected = present
          ? [items.data[1], row(2), row(3), row(4)]
          : [row(2), row(3), row(4)]
        t.deepEqual(list.getSnapshot().data, expected, `${type} late=${late}`)
        t.is(list.rootMetadata().total, expected.length)
        client.dispose()
      }
    }
  })
}

for (const [skip, limit] of [
  [0, 2],
  [2, 2],
  [0, 10],
] as const) {
  test(`a rejected filter change restores its place before a refill, skip=${skip} limit=${limit}`, async t => {
    const { client, items, q, clock } = fixture(t)
    const list = client.query(q.skip(skip).limit(limit))
    list.subscribe(() => {})
    await clock.advance(0)
    const original = list.getSnapshot().data
    const gate = deferred<Row>()
    const read = deferred<void>()
    const find = items.find.bind(items)
    items.find = async params => {
      await read.promise
      return find(params)
    }
    items.patch = () => gate.promise
    const write = client.m.items.patch(skip + 1, { active: false })
    await clock.advance(0)
    t.deepEqual(list.getSnapshot().data, original?.slice(1))
    t.is(list.rootMetadata().total, 3)
    gate.reject(new Error('rejected'))
    await t.throwsAsync(write, { message: 'rejected' })
    await clock.advance(0)
    t.deepEqual(list.getSnapshot().data, original)
    t.is(list.rootMetadata().total, 4)
    read.resolve()
    await clock.advance(10_000)
    t.deepEqual(list.getSnapshot().data, original)
    t.is(list.rootMetadata().total, 4)
  })
}

for (const [skip, otherSkip] of [
  [0, 2],
  [2, 0],
  [0, 4],
  [4, 0],
] as const) {
  test(`parallel pages at offsets ${skip} and ${otherSkip} agree on totals and positions`, async t => {
    for (const change of ['none', 'add', 'remove', 'move']) {
      // A move into an entirely unobserved part of the list leaves no evidence.
      if (change === 'move' && otherSkip === 4) continue
      const { client, items, clock, q } = fixture(t)
      const gate = deferred<void>()
      const find = items.find.bind(items)
      items.find = async params => {
        const result = await find(params)
        if (items.counts.find === 1) await gate.promise
        return result
      }
      const list = client.query(q.skip(skip).limit(2))
      const answers: unknown[] = []
      list.subscribe(state => {
        if (state.status === 'success')
          answers.push({ ids: state.data.map(r => r.id), total: list.rootMetadata().total })
      })
      await clock.advance(0)
      if (change === 'add') items.data[5] = row(5)
      if (change === 'remove') delete items.data[2]
      if (change === 'move') items.data[1] = edits.demote(1)
      client.query(q.skip(otherSkip).limit(2)).subscribe(() => {})
      await clock.advance(0)
      gate.resolve()
      await clock.advance(10000)
      const rows = Object.values(items.data)
        .map(item => item as Row)
        .sort((a, b) => a.rank - b.rank)
      const expected = { ids: rows.slice(skip, skip + 2).map(r => r.id), total: rows.length }
      t.true(answers.length > 0)
      for (const answer of answers) t.deepEqual(answer, expected, change)
      if (change === 'none') t.is(items.counts.find, 2)
      else t.true(items.counts.find <= 3)
      client.dispose()
    }
  })
}
