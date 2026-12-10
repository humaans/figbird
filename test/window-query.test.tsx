import { Component, Suspense, useLayoutEffect, useState, type ReactNode } from 'react'
import test from 'ava'
import {
  createSchema,
  cursorPagination,
  FeathersAdapter,
  Figbird,
  FigbirdProvider,
  service,
  useWindowQuery,
  type FeathersClient,
  type FeathersParams,
  type FeathersService,
  type WindowQueryState,
  type WindowRange,
} from '../lib/index.js'
import { PageChainSlot } from '../lib/core/pageChain.js'
import { CursorChain } from '../lib/core/windowQueryPager.js'
import type { QueryLifecycleConfig } from '../lib/core/queryIdentity.js'
import type { QueryConfig } from '../lib/core/queryTypes.js'
import { RENDER_READ_LEASE_MS } from '../lib/core/renderReadLease.js'
import {
  CursorWindowPager,
  OffsetWindowPager,
  type PagerPage,
  type PagerView,
} from '../lib/core/windowQueryPager.js'
import { TestClock } from './clock.js'
import { dom, it } from './dom.js'
import { createTestApp } from './helpers.js'

interface Item {
  [key: string]: unknown
  id: number
  ownerId: number
  rank: number
  title: string
}

interface ItemService {
  item: Item
}

interface Owner {
  id: number
  name: string
}

interface OwnerService {
  item: Owner
}

const schema = createSchema({
  services: {
    items: service<ItemService>(),
    owners: service<OwnerService>(),
  },
  relationships: {
    items: ({ one }) => ({
      owner: one({ sourceField: 'ownerId', destService: 'owners', destField: 'id' }),
    }),
  },
})

function makeRows(count: number): Item[] {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    ownerId: (index % 2) + 1,
    rank: index + 1,
    title: `Item ${index + 1}`,
  }))
}

function keyed<T extends { id: number }>(rows: T[]): Record<string, T> {
  return Object.fromEntries(rows.map(row => [row.id, row]))
}

interface TestWindowRef<T> {
  subscribe(
    listener: (state: WindowQueryState<T>) => void,
    options: { range: WindowRange; staleTime?: number },
  ): () => void
  getSnapshot(range: WindowRange): WindowQueryState<T>
  refetch(): void
}

function readSettledWindow<T>(ref: TestWindowRef<T>, range: WindowRange, staleTime?: number) {
  let unsubscribe = () => {}
  const promise = new Promise<WindowQueryState<T>>(resolve => {
    const check = () => {
      const state = ref.getSnapshot(range)
      if (state.status === 'error' || (state.status === 'success' && !state.isFetching)) {
        resolve(state)
      }
    }
    unsubscribe = ref.subscribe(check, { range, ...(staleTime !== undefined ? { staleTime } : {}) })
    check()
  })
  return { promise, unsubscribe: () => unsubscribe() }
}

test('window query: offset jumps directly, assembles relations, and evicts distant pages', async t => {
  const rows = makeRows(120)
  const { figbird } = createTestApp(schema, {
    items: { data: keyed(rows) },
    owners: {
      data: {
        1: { id: 1, name: 'Ada' },
        2: { id: 2, name: 'Grace' },
      },
    },
  })
  const ref = figbird.window(figbird.q.items.orderBy('rank', 'asc').related('owner'), {
    pageSize: 10,
    preloadPages: 1,
    maxPages: 3,
  })

  const first = readSettledWindow(ref, { start: 50, end: 55 })
  const firstState = await first.promise
  t.is(firstState.status, 'success')
  if (firstState.status !== 'success') return
  t.is(firstState.total, 120)
  t.is(firstState.data.get(50)?.id, 51)
  t.is(firstState.data.get(50)?.owner?.name, 'Ada')
  t.deepEqual(
    figbird
      .inspect()
      .filter(query => query.serviceName === 'items')
      .map(query => query.query?.$skip)
      .sort((a, b) => Number(a) - Number(b)),
    [40, 50, 60],
  )

  first.unsubscribe()
  const second = readSettledWindow(ref, { start: 90, end: 95 })
  const secondState = await second.promise
  await new Promise<void>(resolve => queueMicrotask(() => resolve()))
  t.is(secondState.status, 'success')
  t.true(ref.getSnapshot({ start: 90, end: 95 }).data.size <= 30)
  t.is(ref.getSnapshot({ start: 90, end: 95 }).data.get(90)?.id, 91)
  t.is(ref.getSnapshot({ start: 90, end: 95 }).data.get(90)?.owner?.name, 'Ada')
  second.unsubscribe()
})

test('window query: offset pages tile a server-capped page size without gaps', async t => {
  const { figbird, feathers } = createTestApp(schema, {
    items: { data: keyed(makeRows(30)) },
    owners: { data: {} },
  })
  // Like Feathers' paginate.max: the server serves at most 4 rows per page.
  const items = feathers.service('items')
  const find = items.find.bind(items)
  items.find = ((params: { query?: Record<string, unknown> } = {}) =>
    find({ ...params, query: { ...params.query, $limit: 4 } })) as never
  const ref = figbird.window(figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 10,
    preloadPages: 0,
    maxPages: 10,
  })

  const range = { start: 0, end: 20 }
  const read = readSettledWindow(ref, range)
  const state = await read.promise
  t.is(state.status, 'success')
  t.deepEqual(
    Array.from({ length: 20 }, (_, index) => state.data.get(index)?.id),
    Array.from({ length: 20 }, (_, index) => index + 1),
  )
  read.unsubscribe()
})

test('window query: a server page cap keeps the retained row budget', async t => {
  const { figbird, feathers } = createTestApp(schema, {
    items: { data: keyed(makeRows(40)) },
    owners: { data: {} },
  })
  const items = feathers.service('items')
  const find = items.find.bind(items)
  items.find = ((params: { query?: Record<string, unknown> } = {}) =>
    find({ ...params, query: { ...params.query, $limit: 5 } })) as never
  const ref = figbird.window(figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 10,
    preloadPages: 0,
    maxPages: 1,
  })

  const top = readSettledWindow(ref, { start: 0, end: 5 })
  await top.promise
  top.unsubscribe()
  const deep = readSettledWindow(ref, { start: 30, end: 35 })
  await deep.promise
  await new Promise<void>(resolve => queueMicrotask(() => resolve()))

  // One configured page is ten rows, so two capped five-row pages stay retained.
  const data = ref.getSnapshot({ start: 30, end: 35 }).data
  t.is(data.get(0)?.id, 1)
  t.is(data.get(30)?.id, 31)
  deep.unsubscribe()
})

test('window query: retention never evicts pages required by active readers', async t => {
  const { figbird } = createTestApp(schema, {
    items: { data: keyed(makeRows(80)) },
    owners: { data: {} },
  })
  const ref = figbird.window(figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 10,
    preloadPages: 0,
    maxPages: 1,
  })

  const top = readSettledWindow(ref, { start: 0, end: 5 })
  const deep = readSettledWindow(ref, { start: 50, end: 55 })
  await Promise.all([top.promise, deep.promise])

  const data = ref.getSnapshot({ start: 0, end: 5 }).data
  t.is(data.get(0)?.id, 1)
  t.is(data.get(50)?.id, 51)
  t.is(data.size, 20)
  top.unsubscribe()
  deep.unsubscribe()
})

test('window query: concurrent cold reads stay warm beyond the page retention budget', async t => {
  const { figbird, feathers } = createTestApp(schema, {
    items: { data: keyed(makeRows(80)) },
    owners: { data: {} },
  })
  const ref = figbird.window(figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 10,
    preloadPages: 0,
    maxPages: 1,
  })
  const top = { start: 0, end: 5 }
  const deep = { start: 50, end: 55 }

  await Promise.all([ref.suspensePromise(top), ref.suspensePromise(deep)])
  await new Promise<void>(resolve => queueMicrotask(resolve))

  t.is(ref.getSnapshot(top).status, 'success')
  t.is(ref.getSnapshot(deep).status, 'success')
  t.is(feathers.service('items').counts.find, 2)

  await ref.suspensePromise(top)
  t.is(feathers.service('items').counts.find, 2)
  ref.releaseColdStart(top)
  ref.releaseColdStart(deep)
})

test('window query: settled cold reads survive parallel siblings within lease and evict after expiry', async t => {
  const {
    figbird: original,
    feathers,
    adapter,
  } = createTestApp(schema, {
    items: { data: keyed(makeRows(20)) },
    owners: { data: {} },
  })
  original.dispose()
  const clock = new TestClock()
  const figbird = new Figbird({ schema, adapter, clock })
  t.teardown(() => figbird.dispose())
  const query = figbird.q.items.orderBy('rank', 'asc')
  const config = { pageSize: 10, preloadPages: 0, maxPages: 2 }
  const abandoned = figbird.window(query, config)

  await abandoned.suspensePromise({ start: 0, end: 5 })
  await clock.advance(10)
  const retry = figbird.window(query, config)

  t.is(retry, abandoned)
  t.is(retry.getSnapshot({ start: 0, end: 5 }).status, 'success')
  t.is(feathers.service('items').counts.find, 1)

  // Over 20 parallel window cold reads stay warm while their render leases are active.
  const pressure = Array.from({ length: 22 }, (_, index) => {
    const ref = figbird.window(query, {
      pageSize: 100 + index,
      preloadPages: 0,
      maxPages: 2,
    })
    return ref.suspensePromise({ start: 0, end: 1 })
  })
  await Promise.all(pressure)
  t.is(abandoned.getSnapshot({ start: 0, end: 5 }).status, 'success')

  // Once the render lease expires, abandoned reads beyond the cache budget evict cleanly.
  await clock.advance(RENDER_READ_LEASE_MS + 1)
  t.not(figbird.window(query, config), abandoned)
})

test('window query: abandoned ranges have a separate bounded retry cache', async t => {
  const { figbird } = createTestApp(schema, {
    items: { data: keyed(makeRows(240)) },
    owners: { data: {} },
  })
  const ref = figbird.window(figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 10,
    preloadPages: 0,
    maxPages: 1,
  })
  const visible = readSettledWindow(ref, { start: 0, end: 5 })
  await visible.promise

  const abandonedRanges = Array.from({ length: 21 }, (_, index) => ({
    start: (index + 1) * 10,
    end: (index + 1) * 10 + 5,
  }))
  for (const range of abandonedRanges) await ref.suspensePromise(range)
  await new Promise<void>(resolve => queueMicrotask(resolve))

  const data = ref.getSnapshot({ start: 0, end: 5 }).data
  t.is(data.size, 210)
  t.is(data.get(0)?.id, 1)
  t.false(data.has(10))
  t.is(data.get(210)?.id, 211)

  for (const range of abandonedRanges) ref.releaseColdStart(range)
  visible.unsubscribe()
})

test('window query: retained pages follow the strictest active reader', async t => {
  const { figbird, feathers } = createTestApp(schema, {
    items: { data: keyed(makeRows(20)) },
    owners: { data: {} },
  })
  const range = { start: 0, end: 5 }
  const ref = figbird.window(figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 10,
    preloadPages: 0,
    maxPages: 2,
  })
  const lenient = readSettledWindow(ref, range)
  await lenient.promise
  const service = feathers.service('items')
  const initialFetches = service.counts.find

  const addStrictReader = (expectedFetches: number) => {
    let unsubscribe = () => {}
    const settled = new Promise<void>(resolve => {
      const check = () => {
        const state = ref.getSnapshot(range)
        if (
          service.counts.find >= expectedFetches &&
          state.status === 'success' &&
          !state.isFetching
        ) {
          resolve()
        }
      }
      unsubscribe = ref.subscribe(check, { range, staleTime: 0 })
      check()
    })
    return { settled, unsubscribe: () => unsubscribe() }
  }

  const firstStrict = addStrictReader(initialFetches + 1)
  await firstStrict.settled
  t.is(service.counts.find, initialFetches + 1)
  firstStrict.unsubscribe()
  await new Promise<void>(resolve => queueMicrotask(resolve))

  const secondStrict = addStrictReader(initialFetches + 2)
  await secondStrict.settled
  t.is(service.counts.find, initialFetches + 2)

  secondStrict.unsubscribe()
  lenient.unsubscribe()
})

it('useWindowQuery: each hook gets an independent first-window Suspense lifecycle', async t => {
  const rows = makeRows(80)
  const { App, feathers, figbird } = createTestApp(schema, {
    items: { data: keyed(rows) },
    owners: { data: {} },
  })
  const { render, flush, act, $, unmount } = dom()
  let showSecond = () => {}
  let moveFirst = () => {}
  const query = figbird.q.items.orderBy('rank', 'asc')
  const config = { pageSize: 10, preloadPages: 0, maxPages: 3 }
  const ref = figbird.window(query, config)

  function Reader({ className, range }: { className: string; range: WindowRange }) {
    const options = { ...config, range }
    const tagged = useWindowQuery(query, { ...options, suspense: false })
    const { data, error } = useWindowQuery(query, options)
    return (
      <div className={className} data-status={tagged.status} data-error={error?.message}>
        {Array.from(data.values(), row => row.id).join(',')}
      </div>
    )
  }

  function Harness() {
    const [second, setSecond] = useState(false)
    const [firstStart, setFirstStart] = useState(0)
    useLayoutEffect(() => {
      showSecond = () => setSecond(true)
      moveFirst = () => setFirstStart(20)
    })
    return (
      <>
        <Suspense fallback={<div className='first-loading' />}>
          <Reader className='first' range={{ start: firstStart, end: firstStart + 5 }} />
        </Suspense>
        {second ? (
          <Suspense fallback={<div className='second-loading' />}>
            <Reader className='second' range={{ start: 50, end: 55 }} />
          </Suspense>
        ) : null}
      </>
    )
  }

  render(
    <App>
      <Harness />
    </App>,
  )
  await flush()
  t.truthy($('.first'))

  feathers.service('items').setDelay(40)
  act(showSecond)
  t.truthy($('.second-loading'))
  t.falsy($('.second'))

  await flush(() => new Promise(resolve => setTimeout(resolve, 60)))
  t.truthy($('.second'))
  t.falsy($('.second-loading'))
  const items = feathers.service('items')
  const workingFind = items.find.bind(items)
  const failure = new Error('window refresh failed')
  items.find = () => Promise.reject(failure)
  await flush(() => ref.refetch())
  const warm = ref.getSnapshot({ start: 0, end: 5 })
  t.is(warm.status, 'success')
  t.is(warm.error, failure)
  t.false(warm.isFetching)
  t.is(warm.data.get(0)?.id, 1)
  t.is($('.first')?.getAttribute('data-status'), 'success')
  t.is($('.first')?.getAttribute('data-error'), failure.message)
  t.falsy($('.first-loading'))
  await ref.suspensePromise({ start: 0, end: 5 })

  items.find = workingFind
  const crossingRange = { start: 5, end: 15 }
  t.is(ref.getSnapshot(crossingRange).status, 'loading')
  await flush(async () => {
    await ref.suspensePromise(crossingRange)
  })
  const crossing = ref.getSnapshot(crossingRange)
  t.is(crossing.status, 'success')
  t.is(crossing.error, failure)
  t.is(crossing.data.get(14)?.id, 15)
  ref.releaseColdStart(crossingRange)

  await flush(async () => {
    ref.refetch()
    await new Promise(resolve => setTimeout(resolve, 60))
  })
  t.is(ref.getSnapshot({ start: 0, end: 5 }).error, null)
  t.is($('.first')?.getAttribute('data-error'), null)

  act(moveFirst)
  t.truthy($('.first'))
  t.falsy($('.first-loading'))
  t.is($('.first')?.getAttribute('data-status'), 'loading')
  await flush(() => new Promise(resolve => setTimeout(resolve, 60)))
  t.is($('.first')?.getAttribute('data-status'), 'success')
  t.is(ref.getSnapshot({ start: 20, end: 25 }).data.get(20)?.id, 21)
  unmount()
})

interface CursorCall {
  after: string | null
  limit: number
}

function createCursorWindowApp(
  initialRows: Item[],
  {
    omitTotal = false,
    gcTime,
    delayMs = 0,
  }: { omitTotal?: boolean; gcTime?: number; delayMs?: number } = {},
) {
  let rows = initialRows
  let pageLimit = 2
  let failure: Error | null = null
  let failAtIndex: number | null = null
  let failAtError: Error | null = null
  let emptyPageAt: number | null = null
  const heldCursors = new Map<string | null, Promise<void>>()
  let heldOwners: Promise<void> | null = null
  let ownerFailure: Error | null = null
  const calls: CursorCall[] = []
  const listeners = new Map<string, Set<(item: unknown) => void>>()
  const cursorService = {
    async find(params: FeathersParams = {}) {
      const query = (params.query ?? {}) as Record<string, unknown>
      const after = (query.$after as string | null) ?? null
      const requestedLimit = query.$limit as number
      calls.push({ after, limit: requestedLimit })
      if (delayMs > 0) await new Promise<void>(resolve => setTimeout(resolve, delayMs))
      const hold = heldCursors.get(after)
      if (hold) await hold
      if (failure) throw failure
      const start = after ? Number(after.slice('cursor:'.length)) : 0
      if (failAtError && start === failAtIndex) throw failAtError
      if (start === emptyPageAt) {
        // A broken server: more rows promised, none returned.
        return { data: [], limit: requestedLimit, hasNextPage: true, endCursor: 'cursor:stuck' }
      }
      // Deliberately return short, non-terminal pages to prove that absolute
      // checkpoints follow actual row counts rather than requested page size.
      const data = rows.slice(start, start + Math.min(pageLimit, requestedLimit))
      const end = start + data.length
      return {
        data,
        limit: requestedLimit,
        hasPreviousPage: start > 0,
        hasNextPage: end < rows.length,
        startCursor: data.length > 0 ? `cursor:${start}` : null,
        endCursor: data.length > 0 ? `cursor:${end}` : null,
        ...(query.$total && !omitTotal ? { total: rows.length } : {}),
      }
    },
    on(event: string, listener: (item: unknown) => void) {
      const eventListeners = listeners.get(event) ?? new Set()
      eventListeners.add(listener)
      listeners.set(event, eventListeners)
    },
    off(event: string, listener: (item: unknown) => void) {
      listeners.get(event)?.delete(listener)
    },
  }
  const ownerService = {
    async find(params: FeathersParams = {}) {
      if (heldOwners) await heldOwners
      if (ownerFailure) throw ownerFailure
      const id = ((params.query ?? {}) as { id?: number | { $in?: number[] } }).id
      const ids = typeof id === 'number' ? [id] : (id?.$in ?? [])
      const data = ids.map(ownerId => ({ id: ownerId, name: `Owner ${ownerId}` }))
      return { data, total: data.length, limit: data.length, skip: 0 }
    },
    on() {},
    off() {},
  }
  const feathers: FeathersClient = {
    service: name =>
      (name === 'owners' ? ownerService : cursorService) as unknown as FeathersService,
  }
  const adapter = new FeathersAdapter(feathers, {
    pagination: { items: cursorPagination() },
  })
  const figbird = new Figbird({
    schema,
    adapter,
    retry: false,
    eventBatchInterval: 0,
    reconcileCooldown: 0,
    ...(gcTime === undefined ? {} : { gcTime }),
  })
  return {
    calls,
    holdOwners() {
      let release = () => {}
      heldOwners = new Promise<void>(resolve => {
        release = () => {
          heldOwners = null
          resolve()
        }
      })
      return release
    },
    figbird,
    failWith(error: Error | null) {
      failure = error
    },
    failOwners(error: Error | null) {
      ownerFailure = error
    },
    failAt(index: number | null, error: Error | null) {
      failAtIndex = index
      failAtError = error
    },
    replaceRows(next: Item[]) {
      rows = next
    },
    setPageLimit(next: number) {
      pageLimit = next
    },
    holdNextCursor(after: string | null) {
      let release = () => {}
      const gate = new Promise<void>(resolve => {
        release = () => {
          heldCursors.delete(after)
          resolve()
        }
      })
      heldCursors.set(after, gate)
      return release
    },
    serveEmptyPageAt(index: number | null) {
      emptyPageAt = index
    },
    emit(event: string, item: Item) {
      for (const listener of listeners.get(event) ?? []) listener(item)
    },
  }
}

test('window query: cursor strategy walks short pages and rebuilds invalid checkpoints', async t => {
  const app = createCursorWindowApp(makeRows(8))
  const ref = app.figbird.window(app.figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 3,
    preloadPages: 0,
    maxPages: 4,
  })
  const range = { start: 5, end: 6 }
  const read = readSettledWindow(ref, range)
  const initial = await read.promise
  t.is(initial.status, 'success')
  if (initial.status !== 'success') return
  t.is(initial.data.get(5)?.id, 6)
  t.deepEqual(
    app.calls.map(call => call.after),
    [null, 'cursor:2', 'cursor:4'],
  )

  const cached = readSettledWindow(ref, { start: 2, end: 3 })
  await cached.promise
  t.is(app.calls.length, 3)
  cached.unsubscribe()

  const callsBeforeRefetch = app.calls.length
  app.replaceRows([{ id: 99, ownerId: 1, rank: 0, title: 'Inserted' }, ...makeRows(8)])
  ref.refetch()
  await new Promise<void>(resolve => {
    const unsubscribe = ref.subscribe(
      state => {
        if (state.status === 'success' && state.data.get(5)?.id === 5 && !state.isFetching) {
          unsubscribe()
          resolve()
        }
      },
      { range },
    )
  })

  t.true(app.calls.length > callsBeforeRefetch)
  t.is(ref.getSnapshot(range).data.get(5)?.id, 5)
  t.true(app.calls.slice(callsBeforeRefetch).some(call => call.after === null))
  t.true(app.calls.slice(callsBeforeRefetch).some(call => call.after === 'cursor:4'))
  const failure = new Error('cursor refresh failed')
  app.failWith(failure)
  const refresh = new Promise<void>(resolve => {
    const unsubscribe = ref.subscribe(
      state => {
        if (state.error === failure && !state.isFetching) {
          unsubscribe()
          resolve()
        }
      },
      { range },
    )
  })
  ref.refetch()
  await refresh
  t.is(ref.getSnapshot(range).status, 'success')

  app.failWith(null)
  const seek = { start: 7, end: 8 }
  t.is(ref.getSnapshot(seek).status, 'loading')
  await ref.suspensePromise(seek)
  t.is(ref.getSnapshot(seek).status, 'success')
  t.is(ref.getSnapshot(seek).data.get(7)?.id, 7)
  ref.releaseColdStart(seek)
  read.unsubscribe()
})

test('window query: cursor pages rebuild after a realtime event past page zero', async t => {
  const rows = makeRows(8)
  const app = createCursorWindowApp(rows)
  const ref = app.figbird.window(app.figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 3,
    preloadPages: 0,
    maxPages: 4,
  })
  const range = { start: 5, end: 6 }
  const read = readSettledWindow(ref, range)
  await read.promise
  const settled = (done: (data: ReturnType<typeof ref.getSnapshot>['data']) => boolean) =>
    new Promise<void>(resolve => {
      const unsubscribe = ref.subscribe(
        state => {
          if (state.status === 'success' && !state.isFetching && done(state.data)) {
            unsubscribe()
            resolve()
          }
        },
        { range },
      )
    })

  // Only page zero hears realtime events. A value-only patch to a later row leaves page
  // zero unchanged, so its refetch alone has to rebuild the chain behind it.
  app.calls.length = 0
  const patched = { ...rows[5]!, title: 'Patched' }
  app.replaceRows([...rows.slice(0, 5), patched, ...rows.slice(6)])
  const afterPatch = settled(data => data.get(5)?.title === 'Patched')
  app.emit('patched', patched)
  await afterPatch
  t.deepEqual(
    app.calls.map(call => call.after),
    [null, 'cursor:2', 'cursor:4'],
  )

  // A membership change walks the chain again past page zero, refetching pages
  // whose cursors repeat instead of serving their cached, shifted rows.
  app.calls.length = 0
  const created = { id: 99, ownerId: 1, rank: 0, title: 'Inserted' }
  app.replaceRows([created, ...rows.slice(0, 5), patched, ...rows.slice(6)])
  const afterCreate = settled(data => data.get(0)?.id === 99)
  app.emit('created', created)
  await afterCreate
  t.deepEqual(
    app.calls.map(call => call.after),
    [null, 'cursor:2', 'cursor:4'],
  )
  t.is(ref.getSnapshot(range).data.get(5)?.id, 5)
  read.unsubscribe()
})

test('window query: a cursor window without a total drops a row removed past page zero', async t => {
  const rows = makeRows(8)
  const app = createCursorWindowApp(rows, { omitTotal: true })
  const ref = app.figbird.window(app.figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 3,
    preloadPages: 0,
    maxPages: 4,
  })
  const range = { start: 3, end: 6 }
  const read = readSettledWindow(ref, range)
  await read.promise
  t.deepEqual(
    [3, 4, 5].map(index => ref.getSnapshot(range).data.get(index)?.id),
    [4, 5, 6],
  )

  // Page zero comes back identical and there is no total to notice the removal with.
  const removed = rows[4]!
  app.replaceRows(rows.filter(row => row !== removed))
  const rebuilt = new Promise<void>(resolve => {
    const unsubscribe = ref.subscribe(
      state => {
        if (state.status === 'success' && !state.isFetching && state.data.get(4)?.id === 6) {
          unsubscribe()
          resolve()
        }
      },
      { range },
    )
  })
  app.emit('removed', removed)
  await rebuilt
  t.deepEqual(
    [3, 4, 5].map(index => ref.getSnapshot(range).data.get(index)?.id),
    [4, 6, 7],
  )
  read.unsubscribe()
})

test('window query: a cursor window without a total forgets its found length after an event', async t => {
  const rows = makeRows(8)
  const app = createCursorWindowApp(rows, { omitTotal: true })
  const ref = app.figbird.window(app.figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 3,
    preloadPages: 0,
    maxPages: 6,
  })
  // Walk to the end once so the window learns the list's length, then look at the top.
  const tail = readSettledWindow(ref, { start: 6, end: 9 })
  await tail.promise
  tail.unsubscribe()
  const range = { start: 0, end: 3 }
  const read = readSettledWindow(ref, range)
  t.is((await read.promise).total, 8)

  // A row lands past the old end. Page zero comes back identical and the end is not in
  // view, so the length is unknown again: keeping 8 would hide the new row for good.
  app.calls.length = 0
  const created = { id: 99, ownerId: 1, rank: 99, title: 'Appended' }
  app.replaceRows([...rows, created])
  const refetched = new Promise<void>(resolve => {
    const unsubscribe = ref.subscribe(
      state => {
        if (app.calls.length > 0 && state.status === 'success' && !state.isFetching) {
          unsubscribe()
          resolve()
        }
      },
      { range },
    )
  })
  app.emit('created', created)
  await refetched
  t.is(ref.getSnapshot(range).total, undefined)
  read.unsubscribe()

  // Walking to the end again finds the new length and the new row.
  const tailRange = { start: 6, end: 9 }
  const again = readSettledWindow(ref, tailRange)
  const state = await again.promise
  t.is(state.total, 9)
  t.is(state.data.get(8)?.id, 99)
  again.unsubscribe()
})

test('window query: refetch() of a cursor window fetches each loaded page once', async t => {
  const app = createCursorWindowApp(makeRows(8))
  const ref = app.figbird.window(app.figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 3,
    preloadPages: 0,
    maxPages: 4,
  })
  const range = { start: 5, end: 6 }
  const read = readSettledWindow(ref, range)
  await read.promise

  app.calls.length = 0
  ref.refetch()
  t.true(ref.getSnapshot(range).isFetching)
  await new Promise<void>(resolve => {
    const unsubscribe = ref.subscribe(
      state => {
        if (state.status === 'success' && !state.isFetching) {
          unsubscribe()
          resolve()
        }
      },
      { range },
    )
  })
  t.deepEqual(
    app.calls.map(call => call.after),
    [null, 'cursor:2', 'cursor:4'],
  )
  read.unsubscribe()
})

test('window query: a failed page-zero refetch shows on a cursor range past page zero', async t => {
  const rows = makeRows(8)
  const app = createCursorWindowApp(rows)
  const ref = app.figbird.window(app.figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 3,
    preloadPages: 0,
    maxPages: 4,
  })
  const range = { start: 5, end: 6 }
  const read = readSettledWindow(ref, range)
  await read.promise

  // The range's own pages are untouched, but nothing behind a failed page zero can be
  // trusted to be current, and the caller needs the error to offer a retry.
  const failure = new Error('page zero is down')
  app.failAt(0, failure)
  const failed = new Promise<void>(resolve => {
    const unsubscribe = ref.subscribe(
      state => {
        if (state.error) {
          unsubscribe()
          resolve()
        }
      },
      { range },
    )
  })
  app.emit('patched', { ...rows[5]!, title: 'Patched' })
  await failed
  const state = ref.getSnapshot(range)
  t.is(state.status, 'success')
  t.is(state.error, failure)
  t.is(state.data.get(5)?.id, 6)
  read.unsubscribe()
})

test('window query: a cursor chain rebuild keeps the old rows visible', async t => {
  const rows = makeRows(8)
  const app = createCursorWindowApp(rows)
  const ref = app.figbird.window(app.figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 3,
    preloadPages: 0,
    maxPages: 5,
  })
  const range = { start: 6, end: 7 }
  const read = readSettledWindow(ref, range)
  await read.promise

  // A create at the tail changes the total, so later pages rebuild from page zero.
  const statuses: string[] = []
  const created = { id: 9, ownerId: 1, rank: 9, title: 'Tail' }
  app.replaceRows([...rows, created])
  const rebuilt = new Promise<void>(resolve => {
    const unsubscribe = ref.subscribe(
      state => {
        statuses.push(state.status)
        if (state.total === 9 && !state.isFetching) {
          unsubscribe()
          resolve()
        }
      },
      { range },
    )
  })
  app.emit('created', created)
  await rebuilt
  t.true(statuses.length > 1)
  t.true(statuses.every(status => status === 'success'))
  t.is(ref.getSnapshot(range).data.get(6)?.id, 7)
  read.unsubscribe()
})

test('window query: an opaque cursor chain rebuilds when page zero membership changes', async t => {
  const rows = makeRows(8)
  const app = createCursorWindowApp(rows)
  const ref = app.figbird.window(app.figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 3,
    preloadPages: 0,
    maxPages: 5,
  })
  const range = { start: 0, end: 8 }
  const read = readSettledWindow(ref, range)
  await read.promise
  const ids = () =>
    Array.from({ length: 8 }, (_, index) => ref.getSnapshot(range).data.get(index)?.id)

  // Row 1 moves to the end: page zero keeps its row count, `cursor:2` and the
  // total, but its rows changed, so the position-encoded cursors behind it moved.
  const moved = { ...rows[0]!, rank: 100 }
  app.replaceRows([...rows.slice(1), moved])
  const rebuilt = new Promise<void>(resolve => {
    const unsubscribe = ref.subscribe(
      state => {
        if (state.data.get(0)?.id === 2 && !state.isFetching) {
          unsubscribe()
          resolve()
        }
      },
      { range },
    )
  })
  app.emit('patched', moved)
  await rebuilt
  t.deepEqual(ids(), [2, 3, 4, 5, 6, 7, 8, 1])
  read.unsubscribe()
})

test('window query: a cursor page with more rows but none returned surfaces an error', async t => {
  const app = createCursorWindowApp(makeRows(8))
  app.serveEmptyPageAt(4)
  const ref = app.figbird.window(app.figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 3,
    preloadPages: 0,
    maxPages: 4,
  })
  const read = readSettledWindow(ref, { start: 5, end: 6 })
  const state = await read.promise
  t.is(state.status, 'error')
  t.is(state.error?.message, 'Native window page reported hasMore without returning rows')
  t.is(ref.getSnapshot({ start: 0, end: 4 }).status, 'success')
  read.unsubscribe()
})

test('window query: unmounting the last subscriber with staleTime does not fire a refetch storm', async t => {
  const { figbird, feathers } = createTestApp(schema, {
    items: { data: keyed(makeRows(25)) },
    owners: { data: {} },
  })
  t.teardown(() => figbird.dispose())

  const ref = figbird.window(figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 5,
    preloadPages: 0,
    maxPages: 5,
  })
  const range = { start: 0, end: 15 }
  const settled = new Promise<void>(resolve => {
    const unsub = ref.subscribe(
      state => {
        if (state.status === 'success' && !state.isFetching && state.data.size === 15) {
          resolve()
          unsub()
        }
      },
      { range, staleTime: 60_000 },
    )
  })
  await settled
  const findsBeforeUnmount = feathers.service('items').counts.find
  // Allow cleanup microtasks / scheduled syncs to run after the last subscriber left.
  await new Promise(resolve => setTimeout(resolve, 20))
  t.is(
    feathers.service('items').counts.find,
    findsBeforeUnmount,
    'unmounting must not resubmit loaded pages with staleTime: 0',
  )
})

test('window query: cursor pager lifts stale terminal cap when a non-zero done page grows', async t => {
  const rows = makeRows(5)
  const app = createCursorWindowApp(rows, { omitTotal: true })
  const ref = app.figbird.window(app.figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 3,
    preloadPages: 0,
    maxPages: 5,
  })
  const firstRead = readSettledWindow(ref, { start: 0, end: 5 })
  await firstRead.promise
  t.is(ref.getSnapshot({ start: 0, end: 5 }).total, 5)
  t.is(ref.getSnapshot({ start: 0, end: 5 }).data.size, 5)

  // List grows past page 1's old terminal index (5 -> 8) without server total.
  const expanded = makeRows(8)
  app.replaceRows(expanded)
  ref.refetch()
  const expandedRead = readSettledWindow(ref, { start: 0, end: 8 })
  const state = await expandedRead.promise
  t.is(state.status, 'success')
  t.is(state.total, 8)
  t.is(state.data.get(7)?.id, 8)
  firstRead.unsubscribe()
  expandedRead.unsubscribe()
})

test('window query: empty cursor window lifts terminal cap when rows appear', async t => {
  const app = createCursorWindowApp([], { omitTotal: true })
  const ref = app.figbird.window(app.figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 3,
    preloadPages: 0,
    maxPages: 5,
  })
  const emptyRead = readSettledWindow(ref, { start: 0, end: 5 })
  const emptyState = await emptyRead.promise
  t.is(emptyState.status, 'success')
  t.is(emptyState.total, 0)
  t.is(emptyState.data.size, 0)

  // Rows arrive on a formerly empty cursor list without server totals.
  app.replaceRows(makeRows(5))
  ref.refetch()
  const grownRead = readSettledWindow(ref, { start: 0, end: 5 })
  const grownState = await grownRead.promise
  t.is(grownState.status, 'success')
  t.is(grownState.total, 5)
  t.is(grownState.data.get(4)?.id, 5)
  emptyRead.unsubscribe()
  grownRead.unsubscribe()
})

test('window query: value-only page 0 refetch preserves inferred end when server omits total', async t => {
  const rows = makeRows(5)
  const app = createCursorWindowApp(rows, { omitTotal: true })
  const ref = app.figbird.window(app.figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 3,
    preloadPages: 0,
    maxPages: 5,
  })
  const range = { start: 0, end: 10 }
  const read = readSettledWindow(ref, range)
  const initial = await read.promise
  t.is(initial.status, 'success')
  t.is(initial.total, 5)
  t.is(initial.data.size, 5)

  // A value-only patch refetches page 0 without changing the cursor chain; the
  // inferred end from page 1 must stay intact so ranges past 5 stay settled.
  const patched = { ...rows[0]!, title: 'Patched' }
  app.replaceRows([patched, ...rows.slice(1)])
  const afterPatch = new Promise<void>(resolve => {
    const unsub = ref.subscribe(
      state => {
        if (
          state.status === 'success' &&
          !state.isFetching &&
          state.data.get(0)?.title === 'Patched'
        ) {
          unsub()
          resolve()
        }
      },
      { range },
    )
  })
  app.emit('patched', patched)
  await afterPatch

  const settled = ref.getSnapshot(range)
  t.is(settled.status, 'success')
  t.is(settled.total, 5)
  t.is(settled.data.get(0)?.title, 'Patched')
  await ref.suspensePromise(range)
  read.unsubscribe()
})

it('useWindowQuery: Suspense cold start honors caller staleTime without redundant refetch', async t => {
  const {
    figbird: original,
    feathers,
    adapter,
  } = createTestApp(schema, {
    items: { data: keyed(makeRows(20)) },
    owners: { data: {} },
  })
  original.dispose()
  const clock = new TestClock()
  const figbird = new Figbird({ schema, adapter, clock })
  t.teardown(() => figbird.dispose())
  const { render, flush, $, unmount } = dom()
  const query = figbird.q.items.orderBy('rank', 'asc')

  // Keep page 0 warm in queryStore via a first window ref with maxPages: 2.
  const warmRef = figbird.window(query, { pageSize: 10, preloadPages: 0, maxPages: 2 })
  const warmRead = readSettledWindow(warmRef, { start: 0, end: 5 }, 60_000)
  await warmRead.promise
  t.is(feathers.service('items').counts.find, 1)

  await clock.advance(10_000)

  // A second WindowQueryRef (different maxPages) cold-starting with staleTime: 60_000
  // should render immediately from the warm page in queryStore without suspending or fetching.
  let suspended = false
  function Fallback() {
    suspended = true
    return <div className='loading' />
  }
  function View() {
    const { data } = useWindowQuery(query, {
      pageSize: 10,
      preloadPages: 0,
      maxPages: 3,
      range: { start: 0, end: 5 },
      staleTime: 60_000,
    })
    return <div className='rows'>{data.get(0)?.id}</div>
  }

  render(
    <FigbirdProvider figbird={figbird}>
      <Suspense fallback={<Fallback />}>
        <View />
      </Suspense>
    </FigbirdProvider>,
  )
  await flush()
  t.is($('.rows')?.textContent, '1')
  t.false(suspended)
  t.is(feathers.service('items').counts.find, 1)

  warmRead.unsubscribe()
  unmount()
})

it('useWindowQuery: ErrorBoundary retry recovers even while another reader holds the window', async t => {
  const { App, feathers, figbird } = createTestApp(schema, {
    items: { data: keyed(makeRows(80)) },
    owners: { data: {} },
  })
  t.teardown(() => figbird.dispose())
  const { render, flush, act, $, unmount } = dom({ onCaughtError: () => {} })
  const items = feathers.service('items')
  const realFind = items.find.bind(items)
  let failDeep = true
  items.find = ((params: { query?: Record<string, unknown> } = {}) => {
    if (failDeep && params.query?.$skip === 50) {
      return Promise.reject(new Error('page 50 failed'))
    }
    return realFind(params)
  }) as never

  const query = figbird.q.items.orderBy('rank', 'asc')
  const config = { pageSize: 10, preloadPages: 0, maxPages: 4 }

  let resetBoundary = () => {}
  class Boundary extends Component<{ children: ReactNode }, { error: Error | null }> {
    override state: { error: Error | null } = { error: null }
    static getDerivedStateFromError(error: Error) {
      return { error }
    }
    override render() {
      resetBoundary = () => this.setState({ error: null })
      if (this.state.error) return <div className='err'>{this.state.error.message}</div>
      return this.props.children
    }
  }

  function Holder() {
    const { data } = useWindowQuery(query, { ...config, range: { start: 0, end: 5 } })
    return <div className='holder'>{data.get(0)?.id}</div>
  }

  function Deep() {
    const { data } = useWindowQuery(query, { ...config, range: { start: 50, end: 55 } })
    return <div className='deep'>{data.get(50)?.id}</div>
  }

  render(
    <App>
      <Suspense fallback={<div className='loading' />}>
        <Holder />
      </Suspense>
      <Boundary>
        <Suspense fallback={<div className='deep-loading' />}>
          <Deep />
        </Suspense>
      </Boundary>
    </App>,
  )
  await flush()
  t.is($('.holder')?.textContent, '1')
  t.is($('.err')?.textContent, 'page 50 failed')

  // Clear the failure and retry the boundary while Holder keeps the WindowQueryRef alive.
  failDeep = false
  act(resetBoundary)
  await flush()
  t.is($('.holder')?.textContent, '1')
  t.is($('.deep')?.textContent, '51')
  t.falsy($('.err'))
  unmount()
})

test('window query pagers: planSync and pageSucceeded are pure unidirectional plans', t => {
  const ast = {
    kind: 'find' as const,
    service: 'items',
    cardinality: 'many' as const,
    query: {},
    related: {},
  }
  const makeView = (pages: PagerPage[], total?: number): PagerView => {
    const map = new Map(pages.map(page => [page.start, page]))
    return {
      total,
      page: start => map.get(start),
      pages: () => map.values(),
    }
  }

  // OffsetWindowPager returns drop plan when server caps page size.
  const offsetPager = new OffsetWindowPager({ pageSize: 10, serviceName: 'items', ast })
  const offsetPlan = offsetPager.planSync(new Set([0, 10]))
  t.deepEqual(offsetPlan, { ensure: [0, 10], touch: [] })
  const capEffect = offsetPager.pageSucceeded(
    {
      start: 0,
      rowCount: 4,
      ids: [1, 2, 3, 4],
      continuation: { kind: 'offset', offset: 4 },
      total: 20,
      revision: 1,
    },
    makeView([
      { start: 0, status: 'success', rowCount: 4 },
      { start: 10, status: 'loading', rowCount: 0 },
    ]),
  )
  t.deepEqual(capEffect, { updateTotal: true, total: 20, drop: [10] })

  // CursorWindowPager returns pure ensure/touch plans and retire/fail/total effects.
  const cursorPager = new CursorWindowPager({ pageSize: 3, serviceName: 'items', ast }, undefined)
  t.deepEqual(cursorPager.planSync(new Set([3]), makeView([])), { ensure: [0], touch: [] })

  const page0Effect = cursorPager.pageSucceeded(
    {
      start: 0,
      rowCount: 3,
      ids: [1, 2, 3],
      continuation: { kind: 'cursor', cursor: 'c3' },
      total: 8,
      revision: 1,
    },
    makeView([{ start: 0, status: 'success', rowCount: 3 }]),
  )
  t.deepEqual(page0Effect, { updateTotal: true, total: 8 })
  t.deepEqual(
    cursorPager.planSync(new Set([3]), makeView([{ start: 0, status: 'success', rowCount: 3 }], 8)),
    { ensure: [0, 3], touch: [] },
  )

  // Membership change on page 0 retires descendant pages without calling back into WindowQueryRef.
  const rebuildEffect = cursorPager.pageSucceeded(
    {
      start: 0,
      rowCount: 3,
      ids: [99, 1, 2],
      continuation: { kind: 'cursor', cursor: 'c2' },
      total: 9,
      revision: 2,
    },
    makeView(
      [
        { start: 0, status: 'success', rowCount: 3 },
        { start: 3, status: 'success', rowCount: 3 },
      ],
      8,
    ),
  )
  t.deepEqual(rebuildEffect, { updateTotal: true, total: 9, retire: [3] })

  // Empty page claiming hasMore returns a fail effect.
  const protocolErrorEffect = cursorPager.pageSucceeded(
    {
      start: 3,
      rowCount: 0,
      ids: [],
      continuation: { kind: 'cursor', cursor: 'stuck' },
      total: undefined,
      revision: 1,
    },
    makeView([{ start: 0, status: 'success', rowCount: 3 }], 9),
  )
  t.is(
    protocolErrorEffect.fail?.message,
    'Native window page reported hasMore without returning rows',
  )
})

test('window query: staleTime Infinity is preserved and stricter claim respects fetchedAfter', async t => {
  const {
    figbird: original,
    feathers,
    adapter,
  } = createTestApp(schema, {
    items: { data: keyed(makeRows(40)) },
    owners: { data: {} },
  })
  original.dispose()
  const clock = new TestClock()
  const figbird = new Figbird({ schema, adapter, clock })
  t.teardown(() => figbird.dispose())
  const query = figbird.q.items.orderBy('rank', 'asc')
  const config = { pageSize: 10, preloadPages: 0, maxPages: 4 }
  const ref = figbird.window(query, config)

  // Explicit staleTime: Infinity must not fall back to the 5-minute default.
  const infRead = readSettledWindow(ref, { start: 0, end: 5 }, Infinity)
  await infRead.promise
  t.is(feathers.service('items').counts.find, 1)
  await clock.advance(10 * 60_000)
  const infSecond = readSettledWindow(ref, { start: 0, end: 5 }, Infinity)
  await infSecond.promise
  t.is(feathers.service('items').counts.find, 1)
  infRead.unsubscribe()
  infSecond.unsubscribe()
  await new Promise<void>(resolve => queueMicrotask(resolve))

  // A stricter staleTime: 0 subscriber claiming a freshly-fetched cold start within the
  // adoption window must not redundantly refetch rows this cold start just fetched.
  const freshRef = figbird.window(query, { pageSize: 10, preloadPages: 0, maxPages: 5 })
  await freshRef.suspensePromise({ start: 0, end: 5 }, 60_000)
  t.is(feathers.service('items').counts.find, 2)
  const strict = readSettledWindow(freshRef, { start: 0, end: 5 }, 0)
  await strict.promise
  t.is(feathers.service('items').counts.find, 2)
  strict.unsubscribe()
})

test('window query: abandoned settled cold reads do not clamp freshness or block owner cleanup', async t => {
  const { figbird, feathers } = createTestApp(schema, {
    items: { data: keyed(makeRows(80)) },
    owners: { data: {} },
  })
  t.teardown(() => figbird.dispose())
  const query = figbird.q.items.orderBy('rank', 'asc')
  const config = { pageSize: 10, preloadPages: 0, maxPages: 4 }
  const ref = figbird.window(query, config)

  // Start and settle an abandoned cold read with staleTime: 0 on range [20, 25].
  await ref.suspensePromise({ start: 20, end: 25 }, 0)
  t.is(feathers.service('items').counts.find, 1)

  // A real subscriber with staleTime: 60_000 on [0, 5] must not be clamped to 0.
  const owner = readSettledWindow(ref, { start: 0, end: 5 }, 60_000)
  await owner.promise
  const findsAfterOwner = feathers.service('items').counts.find
  const secondOwner = readSettledWindow(ref, { start: 0, end: 5 }, 60_000)
  await secondOwner.promise
  t.is(feathers.service('items').counts.find, findsAfterOwner)

  // Unmounting the last owner cleans up the ref even though the abandoned settled read remains.
  owner.unsubscribe()
  secondOwner.unsubscribe()
  await new Promise<void>(resolve => queueMicrotask(resolve))
  t.not(figbird.window(query, config), ref)
})

it('useWindowQuery: ErrorBoundary retry recovers from a held cursor protocol error', async t => {
  const app = createCursorWindowApp(makeRows(8))
  app.serveEmptyPageAt(4)
  t.teardown(() => app.figbird.dispose())
  const { render, flush, act, $, unmount } = dom({ onCaughtError: () => {} })
  const query = app.figbird.q.items.orderBy('rank', 'asc')
  const config = { pageSize: 3, preloadPages: 0, maxPages: 4 }

  let resetBoundary = () => {}
  class Boundary extends Component<{ children: ReactNode }, { error: Error | null }> {
    override state: { error: Error | null } = { error: null }
    static getDerivedStateFromError(error: Error) {
      return { error }
    }
    override render() {
      resetBoundary = () => this.setState({ error: null })
      if (this.state.error) return <div className='err'>{this.state.error.message}</div>
      return this.props.children
    }
  }

  function Holder() {
    const { data } = useWindowQuery(query, { ...config, range: { start: 0, end: 3 } })
    return <div className='holder'>{data.get(0)?.id}</div>
  }

  function Deep() {
    const { data } = useWindowQuery(query, { ...config, range: { start: 5, end: 6 } })
    return <div className='deep'>{data.get(5)?.id}</div>
  }

  render(
    <FigbirdProvider figbird={app.figbird}>
      <Suspense fallback={<div className='loading' />}>
        <Holder />
      </Suspense>
      <Boundary>
        <Suspense fallback={<div className='deep-loading' />}>
          <Deep />
        </Suspense>
      </Boundary>
    </FigbirdProvider>,
  )
  await flush()
  t.is($('.holder')?.textContent, '1')
  t.is($('.err')?.textContent, 'Native window page reported hasMore without returning rows')

  // Fix the server response and retry the boundary while Holder keeps the window alive.
  app.serveEmptyPageAt(null)
  act(resetBoundary)
  await flush()
  t.is($('.holder')?.textContent, '1')
  t.is($('.deep')?.textContent, '6')
  t.falsy($('.err'))
  unmount()
})

test('window query: failed cursor chain rebuild surfaces error instead of hanging in loading', async t => {
  const app = createCursorWindowApp(makeRows(8))
  t.teardown(() => app.figbird.dispose())
  const ref = app.figbird.window(app.figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 3,
    preloadPages: 0,
    maxPages: 4,
  })
  const deepRange = { start: 4, end: 6 }
  const read = readSettledWindow(ref, deepRange)
  const initial = await read.promise
  t.is(initial.status, 'success')
  if (initial.status !== 'success') return
  t.is(initial.data.get(4)?.id, 5)
  t.is(initial.data.get(5)?.id, 6)

  // Insert a row at the front so page 0's realtime refetch retires pages 2 and 4
  // and rebuilds cached page 2 (`cursor:2`), whose revalidation fails.
  const inserted: Item = { id: 99, ownerId: 1, rank: 0, title: 'Inserted' }
  app.replaceRows([inserted, ...makeRows(8)])
  app.failAt(2, new Error('rebuild failed'))

  const rebuildResult = new Promise<WindowQueryState<Item>>(resolve => {
    const unsubscribe = ref.subscribe(
      () => {
        const snapshot = ref.getSnapshot(deepRange)
        if (snapshot.status === 'error') {
          unsubscribe()
          resolve(snapshot)
        }
      },
      { range: deepRange },
    )
  })
  app.emit('created', inserted)

  const failed = await rebuildResult
  t.is(failed.status, 'error')
  t.is(failed.error?.message, 'rebuild failed')
  t.false(failed.isFetching)
  t.is(failed.data.get(0)?.id, 99)
  t.is(failed.data.get(2), undefined)
  await t.throwsAsync(ref.suspensePromise(deepRange), { message: 'rebuild failed' })

  // Clearing the failure and refetching recovers the rebuilt chain.
  app.failAt(null, null)
  const recovered = new Promise<WindowQueryState<Item>>(resolve => {
    const unsubscribe = ref.subscribe(
      () => {
        const snapshot = ref.getSnapshot(deepRange)
        if (
          snapshot.status === 'success' &&
          !snapshot.isFetching &&
          snapshot.data.get(4)?.id === 4
        ) {
          unsubscribe()
          resolve(snapshot)
        }
      },
      { range: deepRange },
    )
  })
  ref.refetch()
  const ok = await recovered
  t.is(ok.status, 'success')
  t.is(ok.data.get(4)?.id, 4)
  read.unsubscribe()
})

test('window query: scrolling with staleTime 0 does not refetch retained pages', async t => {
  const { figbird, feathers } = createTestApp(schema, {
    items: { data: keyed(makeRows(60)) },
    owners: { data: {} },
  })
  t.teardown(() => figbird.dispose())
  const ref = figbird.window(figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 10,
    preloadPages: 1,
    maxPages: 5,
  })

  const first = readSettledWindow(ref, { start: 0, end: 5 }, 0)
  await first.promise
  t.is(feathers.service('items').counts.find, 2)

  // Synchronous unsubscribe + subscribe mimics useSyncExternalStore on range scroll.
  first.unsubscribe()
  const second = readSettledWindow(ref, { start: 10, end: 15 }, 0)
  await second.promise
  // Only the newly preloaded page 20 should fetch; pages 0 and 10 stay retained.
  t.is(feathers.service('items').counts.find, 3)

  // Scrolling back into retained pages performs zero refetches.
  second.unsubscribe()
  const back = readSettledWindow(ref, { start: 0, end: 5 }, 0)
  await back.promise
  t.is(feathers.service('items').counts.find, 3)
  back.unsubscribe()
})

test('window query: unmounting last reader with leftover settled cold read does not refetch before cleanup', async t => {
  const { figbird, feathers } = createTestApp(schema, {
    items: { data: keyed(makeRows(80)) },
    owners: { data: {} },
  })
  t.teardown(() => figbird.dispose())
  const query = figbird.q.items.orderBy('rank', 'asc')
  const config = { pageSize: 10, preloadPages: 0, maxPages: 4 }
  const ref = figbird.window(query, config)

  // Settle an abandoned cold read with staleTime: 0 on [20, 25].
  await ref.suspensePromise({ start: 20, end: 25 }, 0)
  t.is(feathers.service('items').counts.find, 1)

  // Subscribe a real owner with staleTime: 60_000 on [0, 5].
  const owner = readSettledWindow(ref, { start: 0, end: 5 }, 60_000)
  await owner.promise
  const findsBeforeUnmount = feathers.service('items').counts.find
  t.is(findsBeforeUnmount, 2)

  // Unmounting the last owner must clean up without refetching retained pages.
  owner.unsubscribe()
  await new Promise<void>(resolve => setTimeout(resolve, 20))
  t.is(feathers.service('items').counts.find, findsBeforeUnmount)
  t.not(figbird.window(query, config), ref)
})

test('window query: cursor pager protects in-flight loading page when refilling an evicted interior gap', async t => {
  // Server serves 2 rows/page -> checkpoints at 0, 2, 4, 6, 8, 10, 12.
  // gcTime: 0 ensures evicted interior pages actually leave QueryStore and refetch
  // asynchronously (status: 'loading' during #syncPages), reproducing the eviction race.
  const app = createCursorWindowApp(makeRows(14), { gcTime: 0, delayMs: 5 })
  t.teardown(() => app.figbird.dispose())
  const ref = app.figbird.window(app.figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 6,
    preloadPages: 0,
    maxPages: 3,
  })

  // Load [10, 14) (targets {6, 12}) so interior pages 2 and 4 are evicted from
  // WindowQueryRef, then let gcTime: 0 evict them from QueryStore while tail holds ref alive.
  const tail = readSettledWindow(ref, { start: 10, end: 14 })
  const tailState = await tail.promise
  t.is(tailState.status, 'success')
  t.is(tailState.data.get(10)?.id, 11)
  await new Promise<void>(resolve => setTimeout(resolve, 10))

  // Scroll synchronously into [4, 10) (targets {0, 6}): pages 6, 8, 10 stay cached and
  // protected (>= maxPages: 3), while page 2 is created in status: 'loading' to walk the gap.
  // Without protecting planSync.ensure, #evictPages drops page 2 on the same sync pass.
  tail.unsubscribe()
  const mid = readSettledWindow(ref, { start: 4, end: 10 })
  const outcome = await Promise.race([
    mid.promise,
    new Promise<null>(resolve => setTimeout(() => resolve(null), 200)),
  ])
  t.truthy(outcome, 'evicted interior gap must finish loading instead of self-evicting')
  if (!outcome) return
  t.is(outcome.status, 'success')
  t.deepEqual(
    [4, 5, 6, 7, 8, 9].map(i => outcome.data.get(i)?.id),
    [5, 6, 7, 8, 9, 10],
  )
  mid.unsubscribe()
})

test('window query: empty window surfaces refetch isFetching and error for offset and cursor', async t => {
  // Offset empty window
  const { figbird, feathers } = createTestApp(schema, {
    items: { data: {} },
    owners: { data: {} },
  })
  t.teardown(() => figbird.dispose())
  const offsetRef = figbird.window(figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 10,
    preloadPages: 0,
    maxPages: 3,
  })
  const range = { start: 0, end: 5 }
  const offsetRead = readSettledWindow(offsetRef, range)
  const initialOffset = await offsetRead.promise
  t.is(initialOffset.status, 'success')
  t.is(initialOffset.total, 0)

  let rejectRefetch!: (error: Error) => void
  feathers.service('items').find = (() =>
    new Promise((_resolve, reject) => {
      rejectRefetch = reject
    })) as never
  offsetRef.refetch()
  t.true(offsetRef.getSnapshot(range).isFetching)
  rejectRefetch(new Error('offset empty refetch failed'))
  await new Promise<void>(resolve => setTimeout(resolve, 15))
  const failedOffset = offsetRef.getSnapshot(range)
  t.is(failedOffset.status, 'success')
  t.false(failedOffset.isFetching)
  t.is(failedOffset.error?.message, 'offset empty refetch failed')
  offsetRead.unsubscribe()

  // Cursor empty window
  const app = createCursorWindowApp([])
  t.teardown(() => app.figbird.dispose())
  const cursorRef = app.figbird.window(app.figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 3,
    preloadPages: 0,
    maxPages: 3,
  })
  const cursorRead = readSettledWindow(cursorRef, range)
  const initialCursor = await cursorRead.promise
  t.is(initialCursor.status, 'success')
  t.is(initialCursor.total, 0)

  app.failWith(new Error('cursor empty refetch failed'))
  cursorRef.refetch()
  await new Promise<void>(resolve => setTimeout(resolve, 15))
  const failedCursor = cursorRef.getSnapshot(range)
  t.is(failedCursor.status, 'success')
  t.false(failedCursor.isFetching)
  t.is(failedCursor.error?.message, 'cursor empty refetch failed')
  cursorRead.unsubscribe()
})

test('window query: abandoned cold Suspense error is not adopted by a later subscriber', async t => {
  const { figbird, feathers } = createTestApp(schema, {
    items: { data: keyed(makeRows(15)) },
    owners: { data: {} },
  })
  t.teardown(() => figbird.dispose())
  const items = feathers.service('items')
  const realFind = items.find.bind(items)
  let fail = true
  items.find = ((params: Parameters<typeof realFind>[0]) => {
    if (fail) return Promise.reject(new Error('cold window outage'))
    return realFind(params)
  }) as never

  const ref = figbird.window(figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 5,
    preloadPages: 0,
    maxPages: 3,
  })
  const range = { start: 0, end: 5 }
  const cold = ref.suspensePromise(range)
  cold.catch(() => {})
  await Promise.allSettled([cold])
  t.is(ref.getSnapshot(range).status, 'error')

  // Later subscriber arrives within the adoption window after backend recovers: must refetch.
  fail = false
  const read = readSettledWindow(ref, range)
  const settled = await read.promise
  t.is(settled.status, 'success')
  t.is(settled.data.get(0)?.id, 1)
  read.unsubscribe()
})

test('window query: synchronous subscribe + unsubscribe with leftover cold read cleans up pages', async t => {
  const { figbird } = createTestApp(schema, {
    items: { data: keyed(makeRows(30)) },
    owners: { data: {} },
  })
  t.teardown(() => figbird.dispose())

  const ref = figbird.window(figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 10,
    preloadPages: 0,
    maxPages: 3,
  })
  // Settle two cold reads so releasing the subscribing range leaves one settled cold read behind.
  await ref.suspensePromise({ start: 0, end: 5 })
  await ref.suspensePromise({ start: 10, end: 15 })
  const countSubscribers = () =>
    figbird.inspect().reduce((sum, entry) => sum + entry.subscriberCount, 0)
  t.true(countSubscribers() > 0)

  // subscribe() schedules cleanup(false) via releaseColdRead; immediate unsub() schedules cleanup(true).
  const unsub = ref.subscribe(() => {}, { range: { start: 0, end: 5 } })
  unsub()
  await new Promise(resolve => setTimeout(resolve, 10))
  t.is(countSubscribers(), 0, 'owner unmount must clean up all page subscriptions')
})

test('window query: offset empty list retains page 0 under maxPages 1 and preloadPages 1', async t => {
  const { figbird, feathers } = createTestApp(schema, {
    items: { data: {} },
    owners: { data: {} },
  })
  t.teardown(() => figbird.dispose())

  const ref = figbird.window(figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 10,
    preloadPages: 1,
    maxPages: 1,
  })
  const range = { start: 0, end: 10 }
  const read = readSettledWindow(ref, range)
  const settled = await read.promise
  t.is(settled.status, 'success')
  t.is(settled.total, 0)

  // Flush post-settlement sync/eviction. Page 0 must remain retained, not evicted in favor of $skip: 10.
  await new Promise(resolve => setTimeout(resolve, 10))
  const seenSkips: unknown[] = []
  const realFind = feathers.service('items').find.bind(feathers.service('items'))
  feathers.service('items').find = ((params: Parameters<typeof realFind>[0]) => {
    seenSkips.push((params as { query?: { $skip?: number } })?.query?.$skip)
    return realFind(params)
  }) as never
  ref.refetch()
  t.true(ref.getSnapshot(range).isFetching, 'empty offset window must still report isFetching')
  await new Promise(resolve => setTimeout(resolve, 10))
  t.true(seenSkips.includes(0), 'refetch must hit page 0, not only $skip: 10')
  read.unsubscribe()
})

test('window query: cursor chain rebuild does not expose revalidating warm cache rows as ready', async t => {
  const rows = makeRows(12)
  const app = createCursorWindowApp(rows)
  t.teardown(() => app.figbird.dispose())

  const query = app.figbird.q.items.orderBy('rank', 'asc')

  // Load ref with 2-row pages: page 0 ([0, 2)) and page 2 ([2, 4)). Page 1 is never loaded on ref.
  app.setPageLimit(2)
  const ref = app.figbird.window(query, { pageSize: 3, preloadPages: 0, maxPages: 4 })
  const read = readSettledWindow(ref, { start: 0, end: 4 })
  await read.promise
  t.is(ref.getSnapshot({ start: 0, end: 4 }).data.get(2)?.id, 3)

  // Warm cursor:1 directly in QueryStore so #ensurePage(1) hits a cached 'success' snapshot
  // during the rebuild and marks page 1 as revalidating.
  app.setPageLimit(1)
  const warmCursor1 = app.figbird.queryDesc(
    {
      serviceName: 'items',
      method: 'find',
      params: { query: { $sort: { rank: 1 } } },
      page: { limit: 3, after: 'cursor:1', includeTotal: false },
    },
    {
      realtime: 'disabled',
      fetchPolicy: 'swr',
      gcOnUnsubscribe: true,
      server: true,
    } as QueryConfig<Item[], unknown> & QueryLifecycleConfig,
  )
  const unsubWarm = warmCursor1.subscribe(() => {}, { staleTime: Infinity })
  t.teardown(unsubWarm)
  await new Promise(resolve => setTimeout(resolve, 20))
  t.is(warmCursor1.getSnapshot()?.status, 'success')

  // Shrink page 0 to 1 row so rebuilding produces endCursor: 'cursor:1' (index 1 is NOT in
  // #retired, which only holds retired page 2 [2, 4)), while holding cursor:1's revalidation.
  const callsBeforeRebuild = app.calls.filter(call => call.after === 'cursor:1').length
  const releaseCursor1 = app.holdNextCursor('cursor:1')
  const shifted = [{ id: 99, rank: 0, title: 'New top', ownerId: 1 }, ...rows]
  app.replaceRows(shifted)
  app.emit('created', shifted[0]!)
  await new Promise(resolve => setTimeout(resolve, 20))

  // Index 1 is not in #retired and page 1 is revalidating: stale warm cache rows must not leak.
  t.is(ref.getSnapshot({ start: 0, end: 2 }).status, 'loading')
  t.is(ref.getSnapshot({ start: 0, end: 2 }).data.get(1), undefined)

  releaseCursor1()
  await new Promise(resolve => setTimeout(resolve, 20))
  const settled = ref.getSnapshot({ start: 0, end: 2 })
  t.is(settled.status, 'success')
  t.is(settled.data.get(0)?.id, 99)
  t.is(settled.data.get(1)?.id, 1)
  t.is(
    app.calls.filter(call => call.after === 'cursor:1').length,
    callsBeforeRebuild + 1,
    'warm cache revalidation during rebuild must issue a single fetch, not a duplicate follow-up',
  )
  read.unsubscribe()
})

test('window query: cursor chain rebuild revalidates a warm root page whose relation is still cold', async t => {
  // Every row has its own owner, and the rebuild moves item 1 to an owner no query has
  // loaded, so the page rebuilt at index 1 needs a related row that is not cached.
  const rows = makeRows(12).map(row => ({ ...row, ownerId: row.id }))
  const app = createCursorWindowApp(rows)
  t.teardown(() => app.figbird.dispose())

  const query = app.figbird.q.items.orderBy('rank', 'asc').related('owner')
  app.setPageLimit(2)
  const ref = app.figbird.window(query, { pageSize: 3, preloadPages: 0, maxPages: 4 })
  const read = readSettledWindow(ref, { start: 0, end: 4 })
  await read.promise
  t.is(ref.getSnapshot({ start: 0, end: 4 }).data.get(2)?.id, 3)

  // Warm cursor:1's root rows in the store without loading their owner, which no
  // loaded page has needed so far.
  app.replaceRows(rows.map(row => (row.id === 2 ? { ...row, ownerId: 50 } : row)))
  app.setPageLimit(1)
  const warmCursor1 = app.figbird.queryDesc(
    {
      serviceName: 'items',
      method: 'find',
      params: { query: { $sort: { rank: 1 } } },
      page: { limit: 3, after: 'cursor:1', includeTotal: false },
    },
    {
      realtime: 'disabled',
      fetchPolicy: 'swr',
      gcOnUnsubscribe: true,
      server: true,
    } as QueryConfig<Item[], unknown> & QueryLifecycleConfig,
  )
  t.teardown(warmCursor1.subscribe(() => {}, { staleTime: Infinity }))
  await new Promise(resolve => setTimeout(resolve, 20))
  t.is(warmCursor1.getSnapshot()?.status, 'success')

  // Rebuild the chain so page zero ends at cursor:1 while the owner fetch is held: the
  // rebuilt page reads warm root rows but stays loading on its relation.
  const callsBeforeRebuild = app.calls.filter(call => call.after === 'cursor:1').length
  const releaseOwners = app.holdOwners()
  const shifted = [
    { id: 99, rank: 0, title: 'New top', ownerId: 99 },
    ...rows.map(row => (row.id === 1 ? { ...row, ownerId: 60 } : row)),
  ]
  app.replaceRows(shifted)
  app.emit('created', shifted[0]!)
  await new Promise(resolve => setTimeout(resolve, 20))
  t.is(ref.getSnapshot({ start: 0, end: 2 }).data.get(1), undefined)

  releaseOwners()
  await new Promise(resolve => setTimeout(resolve, 20))
  const settled = ref.getSnapshot({ start: 0, end: 2 })
  t.is(settled.status, 'success')
  t.is(settled.data.get(1)?.id, 1, 'the pre-rebuild row at cursor:1 must not be served')
  t.is(settled.data.get(1)?.owner?.name, 'Owner 60')
  t.is(app.calls.filter(call => call.after === 'cursor:1').length, callsBeforeRebuild + 1)
  read.unsubscribe()
})

test('window query: failed revalidation of a warm root page whose relation is still cold surfaces the error', async t => {
  const rows = makeRows(12).map(row => ({ ...row, ownerId: row.id }))
  const app = createCursorWindowApp(rows)
  t.teardown(() => app.figbird.dispose())

  const query = app.figbird.q.items.orderBy('rank', 'asc').related('owner')
  app.setPageLimit(2)
  const ref = app.figbird.window(query, { pageSize: 3, preloadPages: 0, maxPages: 4 })
  const read = readSettledWindow(ref, { start: 0, end: 4 })
  await read.promise

  // Warm cursor:1's root rows in the store without loading their owner.
  app.replaceRows(rows.map(row => (row.id === 2 ? { ...row, ownerId: 50 } : row)))
  app.setPageLimit(1)
  const warmCursor1 = app.figbird.queryDesc(
    {
      serviceName: 'items',
      method: 'find',
      params: { query: { $sort: { rank: 1 } } },
      page: { limit: 3, after: 'cursor:1', includeTotal: false },
    },
    {
      realtime: 'disabled',
      fetchPolicy: 'swr',
      gcOnUnsubscribe: true,
      server: true,
    } as QueryConfig<Item[], unknown> & QueryLifecycleConfig,
  )
  t.teardown(warmCursor1.subscribe(() => {}, { staleTime: Infinity }))
  await new Promise(resolve => setTimeout(resolve, 20))

  // Rebuild the chain so the rebuilt page reads warm root rows, and fail their
  // revalidation while the relation is still loading.
  const releaseOwners = app.holdOwners()
  app.failAt(1, new Error('revalidation failed'))
  const shifted = [{ id: 99, rank: 0, title: 'New top', ownerId: 99 }, ...rows]
  app.replaceRows(shifted)
  app.emit('created', shifted[0]!)
  await new Promise(resolve => setTimeout(resolve, 20))
  releaseOwners()
  await new Promise(resolve => setTimeout(resolve, 20))

  const failed = ref.getSnapshot({ start: 0, end: 2 })
  t.is(failed.status, 'error')
  t.is(failed.error?.message, 'revalidation failed')
  t.is(failed.data.get(1), undefined, 'the pre-rebuild row at cursor:1 must not be served')

  app.failAt(null, null)
  ref.refetch()
  await new Promise(resolve => setTimeout(resolve, 20))
  const recovered = ref.getSnapshot({ start: 0, end: 2 })
  t.is(recovered.status, 'success')
  t.deepEqual(
    [0, 1].map(index => recovered.data.get(index)?.id),
    [99, 1],
  )
  read.unsubscribe()
})

test('page chain slot transitions awaiting-stale-flight -> revalidating -> fresh', t => {
  const slot = new PageChainSlot({ inFlightBeforeAttach: true })
  t.is(slot.phase, 'awaiting-stale-flight')
  t.true(slot.isPending)

  // While the pre-existing request is still fetching, ignore updates.
  t.deepEqual(slot.observe({ isFetching: true, error: null }), {
    kind: 'ignore',
  })

  // Once the stale in-flight request settles, ask caller to refetch and enter revalidating.
  t.deepEqual(slot.observe({ isFetching: false, error: null }, { currentRevision: 5 }), {
    kind: 'refetch',
  })
  t.is(slot.phase, 'revalidating')
  t.true(slot.isPending)

  // Settled stale state (success or prior error) before the refetch starts must be ignored.
  t.deepEqual(slot.observe({ isFetching: false, error: null }, { currentRevision: 5 }), {
    kind: 'ignore',
  })
  t.deepEqual(
    slot.observe(
      { isFetching: false, error: new Error('prior stale error') },
      { currentRevision: 5 },
    ),
    { kind: 'ignore' },
  )
  t.is(slot.phase, 'revalidating')

  // Ignore updates while the epoch's own refetch is in flight.
  t.deepEqual(slot.observe({ isFetching: true, error: null }, { currentRevision: 5 }), {
    kind: 'ignore',
  })

  // A discarded fetch (isFetching=false without advancing revision) stays revalidating.
  t.deepEqual(slot.observe({ isFetching: false, error: null }, { currentRevision: 5 }), {
    kind: 'ignore',
  })
  t.is(slot.phase, 'revalidating')

  // When the revalidation fails, move to 'failed' so stale rows stay hidden on later notifications.
  const err = new Error('revalidation failed')
  t.deepEqual(slot.observe({ isFetching: false, error: err }, { currentRevision: 5 }), {
    kind: 'revalidation-failed',
    error: err,
  })
  t.is(slot.phase, 'failed')
  t.false(slot.isPending)

  // Subsequent notifications on the stale success payload must keep returning 'ignore'.
  t.deepEqual(slot.observe({ isFetching: false, error: err }, { currentRevision: 5 }), {
    kind: 'ignore',
  })
  t.is(slot.phase, 'failed')

  // Starting a retry fetch from 'failed' transitions back to 'revalidating'.
  t.deepEqual(slot.observe({ isFetching: true, error: err }, { currentRevision: 5 }), {
    kind: 'ignore',
  })
  t.is(slot.phase, 'revalidating')
  t.deepEqual(slot.observe({ isFetching: false, error: null }, { currentRevision: 6 }), {
    kind: 'ready',
  })
  t.is(slot.phase, 'fresh')

  // markRevalidating supports retrying a protocol/revalidation error once a newer fetch commits.
  slot.markRevalidating(6)
  t.is(slot.phase, 'revalidating')
  t.deepEqual(slot.observe({ isFetching: true, error: null }, { currentRevision: 6 }), {
    kind: 'ignore',
  })
  t.deepEqual(slot.observe({ isFetching: false, error: null }, { currentRevision: 7 }), {
    kind: 'ready',
  })
  t.is(slot.phase, 'fresh')
})

test('window query: cursor chain rebuild awaits and refetches a stale in-flight page instead of trusting its response', async t => {
  let serverRows = makeRows(8)
  const listeners = new Map<string, Set<(item: unknown) => void>>()
  const holds = new Map<string | null, Array<{ promise: Promise<void>; release(): void }>>()
  const calls: Array<string | null> = []

  const holdNext = (after: string | null) => {
    let release = () => {}
    const promise = new Promise<void>(resolve => {
      release = resolve
    })
    const queue = holds.get(after) ?? []
    queue.push({ promise, release })
    holds.set(after, queue)
    return release
  }

  const cursorService = {
    async find(params: FeathersParams = {}) {
      const query = (params.query ?? {}) as Record<string, unknown>
      const after = (query.$after as string | null) ?? null
      const limit = query.$limit as number
      calls.push(after)
      // Capture rows BEFORE awaiting the hold, modeling a server response read before a write.
      const start = after ? Number(after.slice('cursor:'.length)) : 0
      const snapshot = serverRows.slice(start, start + limit)
      const total = serverRows.length
      const end = start + snapshot.length
      const hold = holds.get(after)?.shift()
      if (hold) await hold.promise
      return {
        data: snapshot,
        limit,
        hasPreviousPage: start > 0,
        hasNextPage: end < total,
        startCursor: snapshot.length > 0 ? `cursor:${start}` : null,
        endCursor: snapshot.length > 0 ? `cursor:${end}` : null,
        ...(query.$total ? { total } : {}),
      }
    },
    on(event: string, listener: (item: unknown) => void) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
    },
    off(event: string, listener: (item: unknown) => void) {
      listeners.get(event)?.delete(listener)
    },
  }

  const adapter = new FeathersAdapter(
    { service: () => cursorService as unknown as FeathersService },
    { pagination: { items: cursorPagination() } },
  )
  const figbird = new Figbird({
    schema,
    adapter,
    retry: false,
    eventBatchInterval: 0,
    reconcileCooldown: 0,
  })
  t.teardown(() => figbird.dispose())

  // Hold the first request for cursor:2 so it is still in flight when page 0 shifts.
  const releaseStale = holdNext('cursor:2')
  const ref = figbird.window(figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 2,
    preloadPages: 0,
    maxPages: 4,
  })
  const unsub = ref.subscribe(() => {}, { range: { start: 0, end: 4 } })
  t.teardown(unsub)
  await new Promise(resolve => setTimeout(resolve, 20))
  t.is(calls.filter(after => after === 'cursor:2').length, 1)

  // Insert a row at the front while stale cursor:2 ([3, 4]) is still in flight.
  // Page 0 refetches to [99, 1], retiring page 2 and re-attaching cursor:2 while still in flight.
  const inserted: Item = { id: 99, rank: 0, title: 'New top', ownerId: 1 }
  serverRows = [inserted, ...serverRows]
  for (const listener of listeners.get('created') ?? []) listener(inserted)
  await new Promise(resolve => setTimeout(resolve, 20))

  // Hold the fresh cursor:2 refetch and release the stale one: stale [3, 4] must NOT be exposed.
  const releaseFresh = holdNext('cursor:2')
  releaseStale()
  await new Promise(resolve => setTimeout(resolve, 20))

  t.is(
    calls.filter(after => after === 'cursor:2').length,
    2,
    'rebuilt window page must refetch cursor:2 instead of accepting the stale in-flight response',
  )
  t.is(ref.getSnapshot({ start: 0, end: 4 }).status, 'loading')
  t.is(ref.getSnapshot({ start: 0, end: 4 }).data.get(2), undefined)

  releaseFresh()
  await new Promise(resolve => setTimeout(resolve, 20))
  const settled = ref.getSnapshot({ start: 0, end: 4 })
  t.is(settled.status, 'success')
  t.deepEqual(
    [0, 1, 2, 3].map(index => settled.data.get(index)?.id),
    [99, 1, 2, 3],
  )
})

test('window query: late commit of pre-retirement cursor page still revalidates after #retired clears', async t => {
  let serverRows = makeRows(8)
  const listeners = new Map<string, Set<(item: unknown) => void>>()
  const holds = new Map<string | null, Array<{ promise: Promise<void>; release(): void }>>()
  const calls: Array<string | null> = []

  const holdNext = (after: string | null) => {
    let release = () => {}
    const promise = new Promise<void>(resolve => {
      release = resolve
    })
    const queue = holds.get(after) ?? []
    queue.push({ promise, release })
    holds.set(after, queue)
    return release
  }

  const cursorService = {
    async find(params: FeathersParams = {}) {
      const query = (params.query ?? {}) as Record<string, unknown>
      const after = (query.$after as string | null) ?? null
      const limit = query.$limit as number
      calls.push(after)
      const start = after ? Number(after.slice('cursor:'.length)) : 0
      const snapshot = serverRows.slice(start, start + limit)
      const total = serverRows.length
      const end = start + snapshot.length
      const hold = holds.get(after)?.shift()
      if (hold) await hold.promise
      return {
        data: snapshot,
        limit,
        hasPreviousPage: start > 0,
        hasNextPage: end < total,
        startCursor: snapshot.length > 0 ? `cursor:${start}` : null,
        endCursor: snapshot.length > 0 ? `cursor:${end}` : null,
        ...(query.$total ? { total } : {}),
      }
    },
    on(event: string, listener: (item: unknown) => void) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
    },
    off(event: string, listener: (item: unknown) => void) {
      listeners.get(event)?.delete(listener)
    },
  }

  const adapter = new FeathersAdapter(
    { service: () => cursorService as unknown as FeathersService },
    { pagination: { items: cursorPagination() } },
  )
  const figbird = new Figbird({
    schema,
    adapter,
    retry: false,
    eventBatchInterval: 0,
    reconcileCooldown: 0,
  })
  t.teardown(() => figbird.dispose())

  // Start cursor:2 while held in flight (captures stale [3, 4]) and keep its QueryStore entry
  // pinned across the viewport shrink so it actually commits [3, 4] instead of being vacuumed
  // by gcOnUnsubscribe.
  const releaseStale = holdNext('cursor:2')
  const ref = figbird.window(figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 2,
    preloadPages: 0,
    maxPages: 4,
  })
  let unsub = ref.subscribe(() => {}, { range: { start: 0, end: 4 }, staleTime: Infinity })
  await new Promise(resolve => setTimeout(resolve, 20))

  const pinConfig: QueryConfig<Item[], Record<string, unknown>> & QueryLifecycleConfig = {
    realtime: 'disabled',
    fetchPolicy: 'swr',
    gcOnUnsubscribe: true,
    server: true,
  }
  const pinCursor2 = figbird.queryDesc(
    {
      serviceName: 'items',
      method: 'find',
      params: { query: { $sort: { rank: 1 } } },
      page: { limit: 2, after: 'cursor:2', includeTotal: false },
    },
    pinConfig,
  )
  const unsubPin = pinCursor2.subscribe(() => {}, { staleTime: Infinity })
  t.teardown(() => unsubPin())

  // Shrink viewport to page 0 only, then shift page 0 so page 2 is retired and #retired clears.
  unsub()
  unsub = ref.subscribe(() => {}, { range: { start: 0, end: 2 }, staleTime: Infinity })
  const inserted: Item = { id: 99, rank: 0, title: 'New top', ownerId: 1 }
  serverRows = [inserted, ...serverRows]
  for (const listener of listeners.get('created') ?? []) listener(inserted)
  await new Promise(resolve => setTimeout(resolve, 20))

  // Now the pre-retirement cursor:2 commits with a HIGHER fetchedRevision than page 0!
  releaseStale()
  await new Promise(resolve => setTimeout(resolve, 20))
  t.deepEqual(
    (pinCursor2.getSnapshot()?.data as Item[] | undefined)?.map(item => item.id),
    [3, 4],
    'pre-retirement cursor:2 must have actually committed stale rows to the shared QueryStore entry',
  )

  // Expand viewport back to [0, 4): page 2 must still revalidate instead of trusting [3, 4].
  unsub()
  unsub = ref.subscribe(() => {}, { range: { start: 0, end: 4 }, staleTime: Infinity })
  t.teardown(() => unsub())
  await new Promise(resolve => setTimeout(resolve, 20))

  const settled = ref.getSnapshot({ start: 0, end: 4 })
  t.is(settled.status, 'success')
  t.is(calls.filter(after => after === 'cursor:2').length, 2)
  t.deepEqual(
    [0, 1, 2, 3].map(index => settled.data.get(index)?.id),
    [99, 1, 2, 3],
  )
  t.deepEqual(
    (pinCursor2.getSnapshot()?.data as Item[] | undefined)?.map(item => item.id),
    [2, 3],
  )
})

test('window query: second subscriber joining after failed cursor revalidation never exposes stale rows', async t => {
  const rows = makeRows(8)
  const app = createCursorWindowApp(rows)
  t.teardown(() => app.figbird.dispose())

  const ref = app.figbird.window(app.figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 2,
    preloadPages: 0,
    maxPages: 4,
  })
  const range = { start: 0, end: 4 }
  const first = readSettledWindow(ref, range, Infinity)
  await first.promise
  t.deepEqual(
    [0, 1, 2, 3].map(index => ref.getSnapshot(range).data.get(index)?.id),
    [1, 2, 3, 4],
  )

  // Shift page 0 and fail page 2's revalidation so page 2 holds stale cached rows [3, 4] behind page.failure.
  app.failAt(2, new Error('revalidation failed'))
  const inserted: Item = { id: 99, rank: 0, title: 'New top', ownerId: 1 }
  app.replaceRows([inserted, ...rows])
  app.emit('created', inserted)
  await new Promise(resolve => setTimeout(resolve, 20))
  t.is(ref.getSnapshot(range).status, 'error')

  // A second subscriber joins with staleTime: 0 while page 2 is held/failing: stale [99, 1, 3, 4]
  // must NEVER appear as a successful snapshot.
  const releaseRetry = app.holdNextCursor('cursor:2')
  app.failAt(null, null)
  const observed: Array<{ status: string; ids: Array<number | undefined> }> = []
  const unsubSecond = ref.subscribe(
    state => {
      observed.push({
        status: state.status,
        ids: [0, 1, 2, 3].map(index => state.data.get(index)?.id),
      })
    },
    { range, staleTime: 0 },
  )
  t.teardown(unsubSecond)
  await new Promise(resolve => setTimeout(resolve, 20))

  const duringRetry = ref.getSnapshot(range)
  t.not(duringRetry.status, 'success')
  t.is(duringRetry.data.get(2), undefined)
  for (const snap of observed) {
    if (snap.status === 'success') {
      t.notDeepEqual(snap.ids, [99, 1, 3, 4], 'stale pre-rebuild rows must never leak as success')
    }
  }

  releaseRetry()
  await new Promise(resolve => setTimeout(resolve, 20))
  const recovered = ref.getSnapshot(range)
  t.is(recovered.status, 'success')
  t.deepEqual(
    [0, 1, 2, 3].map(index => recovered.data.get(index)?.id),
    [99, 1, 2, 3],
  )
  first.unsubscribe()
})

test('window query: warm cursor rebuild issues one fetch at staleTime 0, hides pending errors, and never retires failed rows', async t => {
  const rows = makeRows(8)
  const app = createCursorWindowApp(rows)
  t.teardown(() => app.figbird.dispose())

  const ref = app.figbird.window(app.figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 2,
    preloadPages: 0,
    maxPages: 4,
  })
  const range = { start: 0, end: 4 }
  // staleTime: 0 means re-attaching a warm cursor:2 during rebuild starts an SWR fetch inside
  // ref.subscribe(); #ensurePage must NOT queue a duplicate follow-up ref.refetch().
  const first = readSettledWindow(ref, range, 0)
  await first.promise
  const callsBeforeShift = app.calls.filter(call => call.after === 'cursor:2').length
  t.is(callsBeforeShift, 1)

  // Shift page 0 so cursor:2 is retired and immediately re-ensured from warm QueryStore cache.
  const inserted1: Item = { id: 99, rank: 0, title: 'Top 1', ownerId: 1 }
  app.replaceRows([inserted1, ...rows])
  app.emit('created', inserted1)
  await new Promise(resolve => setTimeout(resolve, 25))
  t.is(
    app.calls.filter(call => call.after === 'cursor:2').length,
    callsBeforeShift + 1,
    'warm cache revalidation at staleTime 0 must issue one fetch, not a duplicate follow-up',
  )
  t.deepEqual(
    [0, 1, 2, 3].map(index => ref.getSnapshot(range).data.get(index)?.id),
    [99, 1, 2, 3],
  )

  // Now fail page 2's revalidation on shift #2, then shift page 0 a third time while holding
  // cursor:2: #retirePage(2) must NOT copy page 2's failed stale rows into #retired, and
  // while retrying, getSnapshot must hide the old error behind loading.
  app.failAt(2, new Error('revalidation boom'))
  const inserted2: Item = { id: 98, rank: -1, title: 'Top 2', ownerId: 1 }
  app.replaceRows([inserted2, inserted1, ...rows])
  app.emit('created', inserted2)
  await new Promise(resolve => setTimeout(resolve, 25))
  t.is(ref.getSnapshot(range).status, 'error')

  // Retry via refetch() while holding cursor:2: pending slot must hide stale error.
  app.failAt(null, null)
  const releaseRetry = app.holdNextCursor('cursor:2')
  ref.refetch()
  await new Promise(resolve => setTimeout(resolve, 20))
  const whileRetrying = ref.getSnapshot(range)
  t.is(whileRetrying.status, 'loading')
  t.is(whileRetrying.error, null)

  // While page 2 is still pending/revalidating, shift page 0 again: #retirePage must NOT
  // copy hidden pre-rebuild rows into #retired.
  const inserted3: Item = { id: 97, rank: -2, title: 'Top 3', ownerId: 1 }
  app.replaceRows([inserted3, inserted2, inserted1, ...rows])
  app.emit('created', inserted3)
  await new Promise(resolve => setTimeout(resolve, 20))
  t.is(ref.getSnapshot(range).status, 'loading')
  t.is(ref.getSnapshot(range).data.get(2), undefined)

  // Calling refetch() while page 2 is awaiting-stale-flight must not queue an extra follow-up.
  const callsBeforeManualRefetch = app.calls.filter(call => call.after === 'cursor:2').length
  ref.refetch()
  releaseRetry()
  await new Promise(resolve => setTimeout(resolve, 30))
  t.is(
    app.calls.filter(call => call.after === 'cursor:2').length,
    callsBeforeManualRefetch + 1,
    'manual refetch during awaiting-stale-flight must not queue a duplicate follow-up',
  )
  t.deepEqual(
    [0, 1, 2, 3].map(index => ref.getSnapshot(range).data.get(index)?.id),
    [97, 98, 99, 1],
  )
  first.unsubscribe()
})

test('CursorChain: observing a terminal page with nothing after it does not bump generation', t => {
  const chain = new CursorChain('ordering')
  chain.recordPage(
    {
      start: 0,
      rowCount: 2,
      ids: [1, 2],
      continuation: { kind: 'cursor', cursor: 'cursor:2' },
      total: undefined,
      revision: 1,
    },
    [0],
  )
  t.is(chain.generation, 0)

  // Terminal page with no pages or checkpoints past start=2 must leave generation unchanged.
  const noRetire = chain.recordPage(
    {
      start: 2,
      rowCount: 1,
      ids: [3],
      continuation: { kind: 'done' },
      total: undefined,
      revision: 1,
    },
    [0, 2],
  )
  t.is(noRetire.retire, undefined)
  t.is(chain.generation, 0)

  // Now extend past page 2, then truncate at page 2: retiring page 4 must bump generation.
  chain.recordPage(
    {
      start: 2,
      rowCount: 2,
      ids: [3, 4],
      continuation: { kind: 'cursor', cursor: 'cursor:4' },
      total: undefined,
      revision: 1,
    },
    [0, 2],
  )
  t.is(chain.generation, 0)
  const shrunk = chain.recordPage(
    {
      start: 2,
      rowCount: 1,
      ids: [3],
      continuation: { kind: 'done' },
      total: undefined,
      revision: 1,
    },
    [0, 2, 4],
  )
  t.deepEqual(shrunk.retire, [4])
  t.is(chain.generation, 1)
})

test('window query: a page fetched after a cursor chain rebuild is trusted without a second fetch', async t => {
  const rows = makeRows(8)
  const app = createCursorWindowApp(rows)
  t.teardown(() => app.figbird.dispose())

  const ref = app.figbird.window(app.figbird.q.items.orderBy('rank', 'asc'), {
    pageSize: 2,
    preloadPages: 0,
    maxPages: 4,
  })
  let unsub = ref.subscribe(() => {}, { range: { start: 0, end: 4 }, staleTime: Infinity })
  await new Promise(resolve => setTimeout(resolve, 20))

  // Shrink to page 0 and shift it, so the rebuilt chain retires page 2.
  unsub()
  unsub = ref.subscribe(() => {}, { range: { start: 0, end: 2 }, staleTime: Infinity })
  const inserted: Item = { id: 99, rank: 0, title: 'New top', ownerId: 1 }
  app.replaceRows([inserted, ...rows])
  app.emit('created', inserted)
  await new Promise(resolve => setTimeout(resolve, 20))

  // Something else fetches cursor:2 on the rebuilt chain.
  const fresh = app.figbird.queryDesc(
    {
      serviceName: 'items',
      method: 'find',
      params: { query: { $sort: { rank: 1 } } },
      page: { limit: 2, after: 'cursor:2', includeTotal: false },
    },
    {
      realtime: 'disabled',
      fetchPolicy: 'swr',
      gcOnUnsubscribe: true,
      server: true,
    } as QueryConfig<Item[], unknown> & QueryLifecycleConfig,
  )
  t.teardown(fresh.subscribe(() => {}, { staleTime: 0 }))
  await new Promise(resolve => setTimeout(resolve, 20))
  const cursor2Calls = app.calls.filter(call => call.after === 'cursor:2').length

  unsub()
  unsub = ref.subscribe(() => {}, { range: { start: 0, end: 4 }, staleTime: Infinity })
  t.teardown(() => unsub())
  await new Promise(resolve => setTimeout(resolve, 20))

  const settled = ref.getSnapshot({ start: 0, end: 4 })
  t.is(settled.status, 'success')
  t.deepEqual(
    [0, 1, 2, 3].map(index => settled.data.get(index)?.id),
    [99, 1, 2, 3],
  )
  t.is(app.calls.filter(call => call.after === 'cursor:2').length, cursor2Calls)
})

test('window query: a relation failing during cursor revalidation keeps the revalidated rows', async t => {
  const rows = makeRows(8)
  const app = createCursorWindowApp(rows)
  t.teardown(() => app.figbird.dispose())

  const ref = app.figbird.window(app.figbird.q.items.orderBy('rank', 'asc').related('owner'), {
    pageSize: 2,
    preloadPages: 0,
    maxPages: 4,
  })
  const range = { start: 0, end: 4 }
  const read = readSettledWindow(ref, range, Infinity)
  await read.promise
  t.teardown(read.unsubscribe)

  // Shift page 0 so page 2 revalidates its warm cursor:2 rows. The root refetch succeeds
  // with the rebuilt rows; only the owners refetched alongside it fail.
  app.failOwners(new Error('owners failed'))
  const inserted: Item = { id: 99, rank: 0, title: 'New top', ownerId: 2 }
  app.replaceRows([inserted, ...rows])
  app.emit('created', inserted)
  await new Promise(resolve => setTimeout(resolve, 20))

  const settled = ref.getSnapshot(range)
  t.is(settled.status, 'success')
  t.deepEqual(
    [0, 1, 2, 3].map(index => settled.data.get(index)?.id),
    [99, 1, 2, 3],
  )
})
