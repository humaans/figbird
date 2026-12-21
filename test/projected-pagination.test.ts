import { deferred } from './mutation-test-helpers.js'
import test from 'ava'
import { createSchema, service, Figbird, FeathersAdapter, cursorPagination } from '../lib/index.js'
import { mockFeathers } from './helpers.js'
import { flushTasks } from './clock.js'

const schema = createSchema({
  services: { items: service<{ item: { id: number; name: string } }>() },
})
for (const cursor of [false, true])
  for (const id of [1, 3])
    for (const fail of ['none', 'first', 'second'] as const)
      for (const source of ['realtime', 'mutation'] as const)
        test(`${cursor ? 'cursor' : 'offset'} projected pages remove ${id} once after ${source}, failing ${fail} page`, async t => {
          const feathers = mockFeathers({ items: { data: {} } })
          const items = feathers.service('items')
          const figbird = new Figbird({
            schema,
            adapter: new FeathersAdapter(
              feathers,
              cursor ? { defaultPagination: cursorPagination({}) } : {},
            ),
            eventBatchInterval: 0,
            reconcileCooldown: 0,
            retry: false,
          })
          t.teardown(() => figbird.dispose())
          let rows = [1, 2, 3, 4].map(id => ({ id, name: 'computed ' + id }))
          let offline = false
          items.find = async ({ query: q = {} } = {}) => {
            const start = Number(q.$after ?? q.$skip ?? 0)
            const limit = q.$limit ?? 2
            if (offline && (start === 0 ? fail === 'first' : fail === 'second'))
              throw new Error('offline')
            return {
              data: rows.slice(start, start + limit),
              limit,
              total: rows.length,
              skip: start,
              hasNextPage: start + limit < rows.length,
              endCursor: String(start + limit),
            }
          }
          const ref = figbird.query(
            figbird.q.items.server().paginate({ pageSize: 2, includeTotal: true }),
          )
          t.teardown(ref.subscribe(() => {}))
          await flushTasks()
          ref.loadMore()
          await flushTasks()
          t.deepEqual(ref.getSnapshot().data, rows)
          t.is(ref.getSnapshot().pagination?.total, 4)
          offline = true
          rows = rows.filter(row => row.id !== id)
          if (source === 'mutation') {
            items.remove = async () => ({ id })
            await figbird.m.items.remove(id)
          } else items.emit('removed', { id })
          await flushTasks()
          t.deepEqual(ref.getSnapshot().data, rows)
          // Only the first page supplies the total. Failed reads leave it stale.
          const total = fail === 'first' ? 4 : 3
          t.is(ref.getSnapshot().pagination?.total, total)
          t.is(ref.rootMetadata().total, total)
          items.emit('removed', { id })
          await flushTasks()
          t.deepEqual(ref.getSnapshot().data, rows)
          t.is(ref.getSnapshot().pagination?.total, total)
          offline = false
          ref.refetch()
          await flushTasks()
          ref.loadMore()
          await flushTasks()
          t.deepEqual(ref.getSnapshot().data, rows)
          t.is(ref.getSnapshot().pagination?.total, 3)
        })

for (const cursor of [false, true])
  for (const initialRead of [true, false])
    test(`${cursor ? 'cursor' : 'offset'} late response (initial=${initialRead}) hides the deleted ID and keeps the server total`, async t => {
      const feathers = mockFeathers({ items: { data: {} } })
      const api = feathers.service('items')
      const figbird = new Figbird({
        schema,
        adapter: new FeathersAdapter(
          feathers,
          cursor ? { defaultPagination: cursorPagination({}) } : {},
        ),
        eventBatchInterval: 0,
        reconcileCooldown: 0,
        retry: false,
      })
      t.teardown(() => figbird.dispose())
      const initial = [1, 2].map(id => ({ id, name: String(id) }))
      const stale = deferred<void>()
      let reads = 0
      api.find = async () => {
        reads++
        if (reads === (initialRead ? 1 : 2)) await stale.promise
        if (reads > (initialRead ? 1 : 2)) throw new Error('offline')
        return { data: initial, limit: 2, total: 4, skip: 0, hasNextPage: true, endCursor: '2' }
      }
      const ref = figbird.query(
        figbird.q.items.server().paginate({ pageSize: 2, includeTotal: true }),
      )
      t.teardown(ref.subscribe(() => {}))
      await flushTasks()
      const continuation = ref.rootMetadata().continuation
      if (!initialRead) {
        t.true(ref.getSnapshot().pagination?.hasMore)
        ref.refetch()
        await flushTasks()
      }
      t.is(reads, initialRead ? 1 : 2)
      api.emit('removed', { id: 1 })
      await flushTasks()
      stale.resolve()
      await flushTasks()
      t.true(ref.getSnapshot().pagination?.hasMore)
      if (!initialRead) t.deepEqual(ref.rootMetadata().continuation, continuation)
      t.deepEqual(ref.getSnapshot().data, initial.slice(1))
      t.is(ref.getSnapshot().pagination?.total, 4)
    })

for (const cursor of [false, true])
  test(`${cursor ? 'cursor' : 'offset'} verified omissions repair only the live prefix and retry without skipping rows`, async t => {
    const feathers = mockFeathers({ items: { data: {} } })
    const api = feathers.service('items')
    const figbird = new Figbird({
      schema,
      adapter: new FeathersAdapter(
        feathers,
        cursor ? { defaultPagination: cursorPagination({}) } : {},
      ),
      eventBatchInterval: 0,
      reconcileCooldown: 0,
      retry: false,
    })
    t.teardown(() => figbird.dispose())
    const initial = [1, 2, 3, 4, 5, 6].map(id => ({ id, name: String(id) }))
    let rows = initial
    let offline = false
    api.find = async ({ query: q = {} } = {}) => {
      if (q.labels && offline) throw new Error('offline')
      const start = Number(q.$after ?? q.$skip ?? 0)
      const limit = q.$limit ?? 10
      const ids = (q.id as { $in?: number[] } | undefined)?.$in
      const filtered = ids ? rows.filter(row => ids.includes(row.id)) : rows
      return {
        data: filtered.slice(start, start + limit),
        limit,
        total: filtered.length,
        skip: start,
        hasNextPage: start + limit < filtered.length,
        endCursor: String(start + limit),
      }
    }
    const q = figbird.q.items
    const pages = q.where({ labels: true }).server().paginate({ pageSize: 2, includeTotal: true })
    const ref = figbird.query(pages)
    const frozen = figbird.query(pages.snapshot())
    const all = figbird.query(q.all())
    for (const read of [ref, frozen, all]) t.teardown(read.subscribe(() => {}))
    await flushTasks()
    ref.loadMore()
    frozen.loadMore()
    await flushTasks()
    t.deepEqual(ref.getSnapshot().data, initial.slice(0, 4))
    offline = true
    rows = initial.filter(row => row.id !== 1 && row.id !== 3)
    all.refetch()
    await flushTasks()
    t.deepEqual(all.getSnapshot().data, rows)
    t.deepEqual(ref.getSnapshot().data, [initial[1], initial[3]])
    t.is(ref.getSnapshot().pagination?.total, 6)
    t.deepEqual(frozen.getSnapshot().data, initial.slice(0, 4))
    t.is(frozen.getSnapshot().pagination?.total, 6)
    offline = false
    ref.loadMore()
    await flushTasks()
    t.deepEqual(ref.getSnapshot().data, rows)
    t.is(ref.getSnapshot().pagination?.total, 4)
  })

for (const offline of [false, true])
  test(`a failed loadMore preserves the preceding continuation across deletion (offline=${offline})`, async t => {
    const feathers = mockFeathers({ items: { data: {} } })
    const api = feathers.service('items')
    const figbird = new Figbird({
      schema,
      adapter: new FeathersAdapter(feathers),
      eventBatchInterval: 0,
      reconcileCooldown: 0,
      retry: false,
    })
    t.teardown(() => figbird.dispose())
    let rows = [1, 2, 3, 4, 5].map(id => ({ id, name: String(id) }))
    const more = deferred<void>()
    let fail = false
    api.find = async ({ query: q = {} } = {}) => {
      const skip = Number(q.$skip ?? 0)
      if (skip && fail) {
        await more.promise
        throw new Error('load more failed')
      }
      if (fail && offline) throw new Error('refill failed')
      return { data: rows.slice(skip, skip + 2), limit: 2, total: rows.length, skip }
    }
    const ref = figbird.query(
      figbird.q.items.server().paginate({ pageSize: 2, includeTotal: true }),
    )
    t.teardown(ref.subscribe(() => {}))
    await flushTasks()
    const initial = ref.rootMetadata().continuation
    fail = true
    ref.loadMore()
    await flushTasks()
    rows = rows.slice(1)
    api.emit('removed', { id: 1 })
    await flushTasks()
    more.resolve()
    await flushTasks()
    t.deepEqual(ref.getSnapshot().data, rows.slice(0, offline ? 1 : 2))
    t.true(ref.getSnapshot().pagination?.hasMore)
    t.deepEqual(ref.rootMetadata().continuation, initial)
    t.is(ref.getSnapshot().pagination?.total, offline ? 5 : 4)
    fail = false
    if (offline) {
      ref.loadMore()
      await flushTasks()
    }
    ref.loadMore()
    await flushTasks()
    t.deepEqual(ref.getSnapshot().data, rows)
  })

for (const cursor of [false, true])
  for (const start of [0, 2])
    for (const snapshot of [false, true])
      test(`${cursor ? 'cursor' : 'offset'} window deletion with page ${start} in flight filters the late response (snapshot=${snapshot})`, async t => {
        const feathers = mockFeathers({ items: { data: {} } })
        const figbird = new Figbird({
          schema,
          adapter: new FeathersAdapter(
            feathers,
            cursor ? { defaultPagination: cursorPagination({}) } : {},
          ),
          retry: false,
          eventBatchInterval: 0,
          reconcileCooldown: 0,
        })
        t.teardown(() => figbird.dispose())
        const items = feathers.service('items')
        const gate = deferred<void>()
        const rows = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, name: String(i + 1) }))
        let offline = false
        let held = false
        items.find = async ({ query: q = {} } = {}) => {
          if (offline) throw new Error('offline')
          const skip = Number(q.$after ?? q.$skip ?? 0)
          const data = rows.slice(skip, skip + 2)
          if (skip === start && !held) {
            held = true
            await gate.promise
          }
          return {
            data,
            ...(cursor && skip ? {} : { total: 6 }),
            limit: 2,
            skip,
            hasNextPage: true,
            endCursor: String(skip + 2),
          }
        }
        const query = figbird.q.items.server()
        const ref = figbird.window(snapshot ? query.snapshot() : query, {
          pageSize: 2,
          preloadPages: 0,
          maxPages: 3,
        })
        const range = { start: 0, end: start + 2 }
        t.teardown(ref.subscribe(() => {}, { range }))
        await flushTasks()
        t.true(held)
        offline = true
        items.emit('removed', { id: start + 1 })
        await flushTasks()
        gate.resolve()
        await flushTasks()
        const state = ref.getSnapshot(range)
        const expected = rows.slice(0, range.end).filter(row => snapshot || row.id !== start + 1)
        t.deepEqual([...state.data.values()], expected)
        t.is(state.total, 6)
        t.is(state.error?.message, snapshot ? undefined : 'offline')
      })

for (const order of [
  [0, 2],
  [2, 0],
])
  test(`two late offset pages hide repeated deletions, first response ${order[0]}`, async t => {
    const feathers = mockFeathers({ items: { data: {} } })
    const figbird = new Figbird({
      schema,
      adapter: new FeathersAdapter(feathers),
      retry: false,
      eventBatchInterval: 0,
      reconcileCooldown: 0,
    })
    t.teardown(() => figbird.dispose())
    const items = feathers.service('items')
    const gates = [deferred<void>(), deferred<void>()]
    let offline = false
    items.find = async ({ query: q = {} } = {}) => {
      if (offline) throw new Error('offline')
      const skip = Number(q.$skip)
      await gates[skip / 2]!.promise
      return { data: [{ id: 1 + skip }, { id: 2 + skip }], total: 8, skip, limit: 2 }
    }
    const ref = figbird.window(figbird.q.items.server(), {
      pageSize: 2,
      preloadPages: 0,
      maxPages: 3,
    })
    const range = { start: 0, end: 4 }
    t.teardown(ref.subscribe(() => {}, { range }))
    await flushTasks()
    offline = true
    for (const id of [2, 1, 2, 3]) items.emit('removed', { id })
    for (const skip of order) {
      gates[skip / 2]!.resolve()
      await flushTasks()
    }
    const state = ref.getSnapshot(range)
    t.deepEqual([...state.data.values()], [{ id: 4 }])
    t.is(state.total, 8)
  })

for (const cursor of [false, true])
  for (const mode of cursor ? ['snapshot', 'hidden'] : ['snapshot', 'hidden', 'offline', 'fresh'])
    test(`a projected loadMore replays a deletion before publishing the page (cursor=${cursor}, mode=${mode})`, async t => {
      const feathers = mockFeathers({ items: { data: {} } })
      const items = feathers.service('items')
      const snapshot = mode === 'snapshot'
      let hidden = false
      const figbird = new Figbird({
        schema,
        adapter: new FeathersAdapter(
          feathers,
          cursor ? { defaultPagination: cursorPagination({}) } : {},
        ),
        retry: false,
        reconcileCooldown: 0,
        eventBatchInterval: 0,
        visibility: { isHidden: () => hidden, onChange: () => () => {} },
      })
      t.teardown(() => figbird.dispose())
      const rows = [1, 2, 3, 4].map(id => ({ id, name: String(id) }))
      const gate = deferred<void>()
      let requests = 0
      items.find = async ({ query: q = {} } = {}) => {
        const skip = Number(q.$after ?? q.$skip ?? 0)
        requests++
        if (requests > 2) {
          if (mode === 'fresh' && !skip) return { data: rows.slice(0, 2), limit: 2, total: 3, skip }
          throw new Error('offline')
        }
        if (skip) await gate.promise
        return {
          data: rows.slice(skip, skip + 2),
          ...(cursor && skip ? {} : { total: 4 }),
          limit: 2,
          skip,
          hasNextPage: !skip,
          endCursor: String(skip + 2),
        }
      }
      const query = figbird.q.items.server()
      const ref = figbird.query(
        (snapshot ? query.snapshot() : query).paginate({ pageSize: 2, includeTotal: true }),
      )
      t.teardown(ref.subscribe(() => {}))
      await flushTasks()
      ref.loadMore()
      await flushTasks()
      t.is(requests, 2)
      hidden = mode === 'hidden'
      items.emit('removed', { id: 3 })
      await flushTasks()
      if (mode === 'fresh') t.is(ref.getSnapshot().pagination?.total, 3)
      gate.resolve()
      await flushTasks()
      const expected = snapshot ? rows : rows.filter(row => row.id !== 3)
      t.deepEqual(ref.getSnapshot().data, expected)
      const total = mode === 'fresh' ? 3 : 4
      t.is(ref.getSnapshot().pagination?.total, total)
      t.is(ref.rootMetadata().total, total)
      items.emit('removed', { id: 3 })
      await flushTasks()
      t.is(ref.getSnapshot().pagination?.total, total)
    })

for (const delayed of [false, true])
  test(`a projected cursor window retries a missing page after a failed refill (delayed=${delayed})`, async t => {
    const feathers = mockFeathers({ items: { data: {} } })
    const items = feathers.service('items')
    const figbird = new Figbird({
      schema,
      adapter: new FeathersAdapter(feathers, { defaultPagination: cursorPagination({}) }),
      eventBatchInterval: 0,
      reconcileCooldown: 0,
      retry: false,
    })
    t.teardown(() => figbird.dispose())
    const gate = deferred<void>()
    let reads = 0
    let recovered = false
    items.find = async () => {
      if (recovered)
        return {
          data: [
            { id: 2, name: 'Two' },
            { id: 3, name: 'Three' },
          ],
          total: 2,
          limit: 2,
          skip: 0,
          hasNextPage: false,
        }
      if (++reads > 1) throw new Error('offline')
      if (delayed) await gate.promise
      return {
        data: [
          { id: 1, name: 'One' },
          { id: 2, name: 'Two' },
        ],
        total: 3,
        limit: 2,
        skip: 0,
        hasNextPage: true,
        endCursor: '2',
      }
    }
    const ref = figbird.window(figbird.q.items.server(), {
      pageSize: 2,
      preloadPages: 0,
      maxPages: 3,
    })
    const range = { start: 0, end: 3 }
    t.teardown(ref.subscribe(() => {}, { range: delayed ? range : { start: 0, end: 2 } }))
    await flushTasks()
    items.emit('removed', { id: 1 })
    await flushTasks()
    gate.resolve()
    await flushTasks()
    if (!delayed) t.teardown(ref.subscribe(() => {}, { range, staleTime: Infinity }))
    await flushTasks()
    const state = ref.getSnapshot(range)
    t.is(state.total, 3)
    t.deepEqual(
      [...state.data.values()].map(row => row.id),
      [2],
    )
    // Index 2 is still in the server's reported range and could not load.
    t.is(state.status, 'error')
    t.false(state.isFetching)
    t.is(state.error?.message, 'offline')
    recovered = true
    ref.refetch()
    await flushTasks()
    const fresh = ref.getSnapshot(range)
    t.is(fresh.status, 'success')
    t.is(fresh.total, 2)
    t.is(fresh.error, null)
    t.deepEqual(
      [...fresh.data.values()].map(row => row.id),
      [2, 3],
    )
  })

for (const cursor of [false, true])
  test(`a late projected window count may already exclude the deleted row (cursor=${cursor})`, async t => {
    const feathers = mockFeathers({ items: { data: {} } })
    const items = feathers.service('items')
    const figbird = new Figbird({
      schema,
      adapter: new FeathersAdapter(
        feathers,
        cursor ? { defaultPagination: cursorPagination({}) } : {},
      ),
      eventBatchInterval: 0,
      reconcileCooldown: 0,
      retry: false,
    })
    t.teardown(() => figbird.dispose())
    const gate = deferred<void>()
    let reads = 0
    items.find = async () => {
      const read = ++reads
      if (read > 2) throw new Error('offline')
      if (read === 2) await gate.promise
      return {
        data: (read === 1 ? [1, 2] : [2, 3]).map(id => ({ id, name: String(id) })),
        total: read === 1 ? 4 : 3,
        limit: 2,
        skip: 0,
        hasNextPage: true,
        endCursor: '2',
      }
    }
    const ref = figbird.window(figbird.q.items.server(), {
      pageSize: 2,
      preloadPages: 0,
      maxPages: 3,
    })
    const range = { start: 0, end: 2 }
    t.teardown(ref.subscribe(() => {}, { range }))
    await flushTasks()
    t.is(ref.getSnapshot(range).total, 4)
    ref.refetch()
    await flushTasks()
    t.is(reads, 2)
    items.emit('removed', { id: 1 })
    await flushTasks()
    t.is(ref.getSnapshot(range).total, 4)
    gate.resolve()
    await flushTasks()
    const state = ref.getSnapshot(range)
    t.is(state.total, 3)
    t.is(state.error?.message, 'offline')
  })

test('an older offset page cannot overwrite a newer server total when its retry fails', async t => {
  const feathers = mockFeathers({ items: { data: {} } })
  const items = feathers.service('items')
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    eventBatchInterval: 0,
    reconcileCooldown: 0,
    retry: false,
  })
  t.teardown(() => figbird.dispose())
  const gate = deferred<void>()
  let rows = [1, 2, 3, 4].map(id => ({ id, name: String(id) }))
  let tailReads = 0
  items.find = async ({ query: q = {} } = {}) => {
    const skip = Number(q.$skip)
    const result = { data: rows.slice(skip, skip + 2), total: rows.length, limit: 2, skip }
    if (skip) {
      if (++tailReads === 1) await gate.promise
      else throw new Error('offline')
    }
    return result
  }
  const ref = figbird.window(figbird.q.items.server(), {
    pageSize: 2,
    preloadPages: 0,
    maxPages: 3,
  })
  const range = { start: 0, end: 4 }
  t.teardown(ref.subscribe(() => {}, { range }))
  await flushTasks()
  t.is(tailReads, 1)
  rows = rows.filter(row => row.id !== 3)
  items.emit('removed', { id: 3 })
  await flushTasks()
  t.is(ref.getSnapshot(range).total, 3)
  gate.resolve()
  await flushTasks()
  const state = ref.getSnapshot(range)
  t.is(state.error?.message, 'offline')
  t.deepEqual([...state.data.values()], rows)
  t.is(state.total, 3)
})
