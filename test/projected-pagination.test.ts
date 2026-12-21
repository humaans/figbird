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
          t.is(ref.getSnapshot().pagination?.total, 3)
          t.is(ref.rootMetadata().total, 3)
          items.emit('removed', { id })
          await flushTasks()
          t.deepEqual(ref.getSnapshot().data, rows)
          t.is(ref.getSnapshot().pagination?.total, 3)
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
    test(`${cursor ? 'cursor' : 'offset'} late response (initial=${initialRead}) cannot restore the old total after a deletion`, async t => {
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
      t.is(ref.getSnapshot().pagination?.total, 3)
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
    t.is(ref.getSnapshot().pagination?.total, 4)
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
    t.is(ref.getSnapshot().pagination?.total, 4)
    fail = false
    if (offline) {
      ref.loadMore()
      await flushTasks()
    }
    ref.loadMore()
    await flushTasks()
    t.deepEqual(ref.getSnapshot().data, rows)
  })
