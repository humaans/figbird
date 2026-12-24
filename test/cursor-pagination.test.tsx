import { useLayoutEffect } from 'react'
import test from 'ava'
import React, { type ReactNode } from 'react'
import {
  createSchema,
  cursorPagination,
  FeathersAdapter,
  Figbird,
  FigbirdProvider,
  offsetPagination,
  service,
  useQueryResult,
  type FeathersClient,
  type FeathersParams,
  type FeathersService,
  type VisibilitySource,
} from '../lib/index.js'
import { dom, it } from './dom.js'
import { flushTasks } from './clock.js'
import { waitFor } from './helpers.js'

interface Item {
  id: number
  rank: number
  title?: string
  virtualStatus?: string
}

interface ItemService {
  item: Item
}

const schema = createSchema({ services: { items: service<ItemService>() } })

interface CursorCall {
  query: Record<string, unknown>
}

interface CursorHold {
  promise: Promise<void>
  release(): void
}

function createCursorApp(
  rows: Item[],
  pageSizeWhenFetchingAll = 3,
  {
    visibility,
    retry,
    retryDelay,
    cursorMaxPageSize,
    cursorStability = 'ordering',
    schema: itemSchema = schema,
  }: {
    visibility?: VisibilitySource
    retry?: number | false
    retryDelay?: number
    cursorMaxPageSize?: number
    cursorStability?: 'ordering' | false
    schema?: typeof schema
  } = {},
) {
  let serverRows = rows
  const calls: CursorCall[] = []
  const listeners = new Map<string, Set<(item: unknown) => void>>()
  const reconnectListeners = new Set<() => void>()
  const failingCursors = new Set<string>()
  const cursorHolds = new Map<string, CursorHold[]>()
  const cursorService = {
    async find(params: FeathersParams = {}) {
      const query = (params.query ?? {}) as Record<string, unknown>
      calls.push({ query })
      const limit = query.$limit as number
      const cursor = query.$after as string | null
      if (cursor && failingCursors.delete(cursor)) {
        throw new Error(`failed ${cursor}`)
      }
      const start = cursor ? Number(cursor.slice('cursor:'.length)) : 0
      const data = serverRows.slice(start, start + limit)
      const end = start + data.length
      const hasNextPage = end < serverRows.length
      const hold = cursorHolds.get(cursor ?? 'start')?.shift()
      if (hold) await hold.promise
      return {
        data,
        limit,
        hasPreviousPage: cursor !== null,
        hasNextPage,
        startCursor: data.length > 0 ? `cursor:${start}` : null,
        endCursor: data.length > 0 ? `cursor:${end}` : null,
        ...(query.$total ? { total: serverRows.length } : {}),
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
  const feathers: FeathersClient = {
    service: () => cursorService as unknown as FeathersService,
    io: {
      on(event: string, listener: () => void) {
        if (event === 'reconnect') reconnectListeners.add(listener)
      },
      off(event: string, listener: () => void) {
        if (event === 'reconnect') reconnectListeners.delete(listener)
      },
    },
  }
  const adapter = new FeathersAdapter(feathers, {
    defaultPageSizeWhenFetchingAll: pageSizeWhenFetchingAll,
    pagination: {
      items: cursorPagination({
        ...(cursorMaxPageSize !== undefined ? { maxPageSize: cursorMaxPageSize } : {}),
        ...(cursorStability ? { cursorStability } : {}),
      }),
    },
  })
  const figbird = new Figbird({
    schema: itemSchema,
    adapter,
    eventBatchInterval: 0,
    reconcileCooldown: 0,
    reconnectJitter: 0,
    ...(visibility ? { visibility } : {}),
    ...(retry !== undefined ? { retry } : {}),
    ...(retryDelay !== undefined ? { retryDelay } : {}),
  })
  const Provider = FigbirdProvider<typeof schema, typeof adapter>

  function App({ children }: { children?: ReactNode }) {
    return <Provider figbird={figbird}>{children}</Provider>
  }

  return {
    App,
    adapter,
    calls,
    feathers,
    figbird,
    replaceRows(next: Item[]) {
      serverRows = next
    },
    failNextCursor(cursor: string) {
      failingCursors.add(cursor)
    },
    holdNextCursor(cursor: string) {
      let release = () => {}
      const promise = new Promise<void>(resolve => {
        release = resolve
      })
      const holds = cursorHolds.get(cursor) ?? []
      holds.push({ promise, release })
      cursorHolds.set(cursor, holds)
      return release
    },
    emit(event: string, item: unknown) {
      for (const listener of listeners.get(event) ?? []) listener(item)
    },
    emitReconnect() {
      for (const listener of reconnectListeners) listener()
    },
  }
}

function fakeVisibility(initiallyHidden: boolean) {
  let hidden = initiallyHidden
  const listeners = new Set<() => void>()
  return {
    source: {
      isHidden: () => hidden,
      onChange(listener: () => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    } satisfies VisibilitySource,
    set(nextHidden: boolean) {
      hidden = nextHidden
      for (const listener of listeners) listener()
    },
  }
}

function makeRows(count: number): Item[] {
  return Array.from({ length: count }, (_, index) => ({ id: index + 1, rank: index + 1 }))
}

it('cursor paginate: chains opaque cursors and trusts hasNextPage on a full final page', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, calls, figbird } = createCursorApp(makeRows(6))
  let loadMore: (() => void) | undefined

  function List() {
    const result = useQueryResult(
      figbird.q.items.where({ rank: { $gte: 1 } }).paginate({ pageSize: 3, includeTotal: true }),
    )
    useLayoutEffect(() => {
      loadMore = result.loadMore
    })
    return (
      <div
        className='items'
        data-ids={result.data.map(item => item.id).join(',')}
        data-more={String(result.hasMore)}
        data-total={String(result.total)}
      />
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div>loading</div>}>
        <List />
      </React.Suspense>
    </App>,
  )
  await flush()

  t.is($('.items')?.getAttribute('data-ids'), '1,2,3')
  t.is($('.items')?.getAttribute('data-total'), '6')
  t.deepEqual(calls[0]?.query, {
    rank: { $gte: 1 },
    $limit: 3,
    $after: null,
    $total: true,
  })

  await flush(() => loadMore?.())

  t.is($('.items')?.getAttribute('data-ids'), '1,2,3,4,5,6')
  t.is($('.items')?.getAttribute('data-more'), 'false')
  const nextPageCall = calls.find(call => call.query.$after === 'cursor:3')
  t.deepEqual(nextPageCall?.query, {
    rank: { $gte: 1 },
    $limit: 3,
    $after: 'cursor:3',
  })

  const inspectedPages = figbird.inspect().filter(query => query.page)
  t.deepEqual(
    inspectedPages.map(query => query.page),
    [
      {
        request: { limit: 3, includeTotal: true },
        info: { hasMore: true, endCursor: 'cursor:3', total: 6 },
      },
      {
        request: { limit: 3, after: 'cursor:3', includeTotal: false },
        info: { hasMore: false },
      },
    ],
  )
  t.deepEqual(figbird.inspectRelational()[0]?.pagination, {
    strategy: 'cursor',
    realtime: 'reconcile',
    pageSize: 3,
    includeTotal: true,
    loadedPages: 2,
    hasMore: false,
    isLoadingMore: false,
    total: 6,
  })
  unmount()
})

test('cursor paginate: explain reports adapter-native pagination as server-authoritative', t => {
  const { figbird } = createCursorApp(makeRows(3))

  t.deepEqual(figbird.explain(figbird.q.items.paginate({ pageSize: 3 })).nodes[0], {
    path: '(root)',
    service: 'items',
    kind: 'paginate',
    class: 'server-authoritative',
    reasons: [
      {
        code: 'native-pagination',
        detail: 'adapter-native sequential pagination',
      },
    ],
    realtime: 'refetch',
  })
})

test('cursor all: drains every page without requesting a server total', async t => {
  const { adapter, calls } = createCursorApp(makeRows(7), 3)
  const result = await adapter.findAll('items')

  t.deepEqual(
    (result.data as Item[]).map(item => item.id),
    [1, 2, 3, 4, 5, 6, 7],
  )
  t.is(calls.length, 3)
  t.true(calls.every(call => !Object.hasOwn(call.query, '$total')))
  t.is(result.meta.total, 7)
  t.deepEqual(
    calls.map(call => call.query.$after),
    [null, 'cursor:3', 'cursor:6'],
  )
})

test('cursor all: a global default accepts per-service offset overrides', async t => {
  const { calls, feathers } = createCursorApp(makeRows(201))
  const cursor100 = cursorPagination({ maxPageSize: 100 })
  const adapter = new FeathersAdapter(feathers, {
    defaultPageSizeWhenFetchingAll: 2500,
    defaultPagination: cursor100,
  })
  const result = await adapter.findAll('items')

  t.is(result.data.length, 201)
  t.deepEqual(
    calls.map(call => call.query.$limit),
    [100, 100, 100],
  )

  const adapterWithOverride = new FeathersAdapter(feathers, {
    defaultPagination: cursor100,
    pagination: { items: offsetPagination() },
  })
  t.is(adapterWithOverride.pageSource('items'), undefined)
  t.truthy(adapterWithOverride.pageSource('other-items'))
})

test('cursorPagination: validates and enforces the service maximum', async t => {
  t.throws(() => cursorPagination({ maxPageSize: 0 }), {
    message: /maxPageSize must be a positive integer/,
  })
  t.throws(() => cursorPagination({ maxPageSize: 1.5 }), {
    message: /maxPageSize must be a positive integer/,
  })

  const { adapter, calls } = createCursorApp(makeRows(3), 3, {
    cursorMaxPageSize: 2,
  })
  const pageSource = adapter.pageSource('items')
  if (!pageSource) return t.fail('expected items to expose native pagination')
  await t.throwsAsync(pageSource.find(undefined, { limit: 3, includeTotal: false }), {
    message: /accepts at most 2 rows per page, got 3/,
  })
  t.is(calls.length, 0)
})

it('cursor paginate: realtime rebuilds the loaded prefix with a fresh cursor chain', async t => {
  const { render, unmount, flush, $ } = dom()
  const cursorApp = createCursorApp(makeRows(7))
  let loadMore: (() => void) | undefined

  function List() {
    const result = useQueryResult(cursorApp.figbird.q.items.paginate({ pageSize: 3 }))
    useLayoutEffect(() => {
      loadMore = result.loadMore
    })
    return <div className='items' data-ids={result.data.map(item => item.id).join(',')} />
  }

  render(
    <cursorApp.App>
      <React.Suspense fallback={<div>loading</div>}>
        <List />
      </React.Suspense>
    </cursorApp.App>,
  )
  await flush()
  await flush(() => loadMore?.())
  t.is($('.items')?.getAttribute('data-ids'), '1,2,3,4,5,6')

  const inserted = { id: 99, rank: 0 }
  cursorApp.replaceRows([inserted, ...makeRows(7)])
  await flush(async () => {
    cursorApp.emit('created', inserted)
    await new Promise(resolve => setTimeout(resolve, 20))
  })

  t.is($('.items')?.getAttribute('data-ids'), '99,1,2,3,4,5')
  const lastTwoCalls = cursorApp.calls.slice(-2).map(call => call.query.$after)
  t.deepEqual(lastTwoCalls, [null, 'cursor:3'])
  unmount()
})

test('an ID-less create refreshes an ordered cursor once, as does a manual service refresh', async t => {
  const { figbird, feathers, calls, replaceRows } = createCursorApp(makeRows(1))
  t.teardown(() => figbird.dispose())
  const ref = figbird.query(figbird.q.items.orderBy('rank').paginate({ pageSize: 3 }))
  t.teardown(ref.subscribe(() => {}))
  await ref.suspensePromise()
  Object.assign(feathers.service('items'), {
    create: async () => {
      replaceRows(makeRows(2))
      return { rank: 2 }
    },
  })
  await figbird.m.items.confirmed.create({ rank: 2 }, { params: { query: { $select: ['rank'] } } })
  await settle()
  t.deepEqual(ref.getSnapshot().data, makeRows(2))
  t.is(calls.length, 2)
  figbird.refetch('items')
  await settle()
  t.is(calls.length, 3)
})

it('cursor paginate: stable visible updates merge locally; ordering changes rebuild', async t => {
  const { render, unmount, flush, $ } = dom()
  const initialRows = makeRows(7).map(row => ({ ...row, title: `Item ${row.id}` }))
  const cursorApp = createCursorApp(initialRows)
  let loadMore: (() => void) | undefined

  function List() {
    const result = useQueryResult(
      cursorApp.figbird.q.items.orderBy('rank', 'asc').paginate({ pageSize: 3 }),
    )
    useLayoutEffect(() => {
      loadMore = result.loadMore
    })
    return (
      <div
        className='items'
        data-rows={result.data.map(item => `${item.id}:${item.title}`).join(',')}
      />
    )
  }

  render(
    <cursorApp.App>
      <React.Suspense fallback={<div>loading</div>}>
        <List />
      </React.Suspense>
    </cursorApp.App>,
  )
  await flush()
  await flush(() => loadMore?.())

  const callsBeforePatch = cursorApp.calls.length
  t.is(cursorApp.figbird.inspectRelational()[0]?.pagination?.realtime, 'merge-or-reconcile')
  const renamed = { ...initialRows[4]!, title: 'Renamed' }
  cursorApp.replaceRows(initialRows.map(row => (row.id === renamed.id ? renamed : row)))
  await flush(() => cursorApp.emit('patched', renamed))

  t.is(cursorApp.calls.length, callsBeforePatch)
  t.true($('.items')?.getAttribute('data-rows')?.includes('5:Renamed'))

  const reordered = { ...renamed, rank: 0 }
  cursorApp.replaceRows([reordered, ...initialRows.filter(row => row.id !== reordered.id)])
  await flush(async () => {
    cursorApp.emit('patched', reordered)
    await new Promise(resolve => setTimeout(resolve, 20))
  })

  t.is(cursorApp.calls.length, callsBeforePatch + 2)
  t.true($('.items')?.getAttribute('data-rows')?.startsWith('5:Renamed,1:Item 1'))
  unmount()
})

test('cursor paginate: $and filters keep the stable-update fast path', async t => {
  const { figbird } = createCursorApp(makeRows(3))
  const ref = figbird.query(
    figbird.q.items
      .where({ $or: [{ rank: 1 }, { rank: 2 }] })
      .where({ $or: [{ id: 2 }, { id: 3 }] })
      .orderBy('rank', 'asc')
      .paginate({ pageSize: 3 }),
  )
  const unsubscribe = ref.subscribe(() => {})
  await ref.suspensePromise()
  t.is(figbird.inspectRelational()[0]?.pagination?.realtime, 'merge-or-reconcile')
  unsubscribe()
})

it('cursor paginate: a local merge into an earlier page keeps the drained chain done', async t => {
  const { render, unmount, flush, $ } = dom()
  const initialRows = makeRows(6).map(row => ({ ...row, title: `Item ${row.id}` }))
  const cursorApp = createCursorApp(initialRows)
  let loadMore: (() => void) | undefined

  function List() {
    const result = useQueryResult(
      cursorApp.figbird.q.items.orderBy('rank', 'asc').paginate({ pageSize: 3 }),
    )
    useLayoutEffect(() => {
      loadMore = result.loadMore
    })
    return (
      <div
        className='items'
        data-rows={result.data.map(item => `${item.id}:${item.title}`).join(',')}
        data-more={String(result.hasMore)}
      />
    )
  }

  render(
    <cursorApp.App>
      <React.Suspense fallback={<div>loading</div>}>
        <List />
      </React.Suspense>
    </cursorApp.App>,
  )
  await flush()
  await flush(() => loadMore?.())
  t.is($('.items')?.getAttribute('data-more'), 'false')

  const callsBeforePatch = cursorApp.calls.length
  const renamed = { ...initialRows[1]!, title: 'Renamed' }
  cursorApp.replaceRows(initialRows.map(row => (row.id === renamed.id ? renamed : row)))
  await flush(() => cursorApp.emit('patched', renamed))

  t.is(cursorApp.calls.length, callsBeforePatch)
  t.true($('.items')?.getAttribute('data-rows')?.includes('2:Renamed'))
  t.is($('.items')?.getAttribute('data-more'), 'false')
  unmount()
})

it('cursor paginate: without a cursor stability contract, visible updates rebuild', async t => {
  const { render, unmount, flush } = dom()
  const initialRows = makeRows(3).map(row => ({ ...row, title: `Item ${row.id}` }))
  const cursorApp = createCursorApp(initialRows, 3, { cursorStability: false })

  function List() {
    useQueryResult(cursorApp.figbird.q.items.orderBy('rank', 'asc').paginate({ pageSize: 3 }))
    return null
  }

  render(
    <cursorApp.App>
      <React.Suspense fallback={<div>loading</div>}>
        <List />
      </React.Suspense>
    </cursorApp.App>,
  )
  await flush()

  const callsBeforePatch = cursorApp.calls.length
  const renamed = { ...initialRows[1]!, title: 'Renamed' }
  cursorApp.replaceRows(initialRows.map(row => (row.id === renamed.id ? renamed : row)))
  await flush(async () => {
    cursorApp.emit('patched', renamed)
    await new Promise(resolve => setTimeout(resolve, 20))
  })

  t.is(cursorApp.calls.length, callsBeforePatch + 1)
  unmount()
})

test('a custom operator used only as a sort field preserves cursor reuse', async t => {
  const initial = { id: 1, rank: 1, title: 'First' }
  const app = createCursorApp([initial], 3, {
    schema: createSchema({
      services: {
        items: service<ItemService>().operators({
          rank: limit => row => row.rank >= Number(limit),
        }),
      },
    }),
  })
  t.teardown(() => app.figbird.dispose())
  const ref = app.figbird.query(app.figbird.q.items.orderBy('rank').paginate({ pageSize: 3 }))
  t.teardown(ref.subscribe(() => {}))
  await ref.suspensePromise()
  const renamed = { ...initial, title: 'Renamed' }
  app.replaceRows([renamed])
  app.emit('patched', renamed)
  await new Promise(resolve => setImmediate(resolve))
  t.deepEqual(ref.getSnapshot().data, [renamed])
  t.is(app.calls.length, 1)
  t.is(app.figbird.inspectRelational()[0]?.pagination?.realtime, 'merge-or-reconcile')
})

test('a declared server key prevents cursor reuse even if a field of the same name is unchanged', async t => {
  const initial = { id: 1, rank: 1, virtualStatus: 'visible' }
  const app = createCursorApp([initial], 3, {
    schema: createSchema({
      services: { items: service<ItemService>().operators({ virtualStatus: 'server' }) },
    }),
  })
  t.teardown(() => app.figbird.dispose())
  const query = app.figbird.q.items
    .where({ virtualStatus: 'visible' })
    .orderBy('rank')
    .paginate({ pageSize: 3 })
  const ref = app.figbird.query(query)
  t.teardown(ref.subscribe(() => {}))
  await ref.suspensePromise()
  t.is(app.figbird.inspectRelational()[0]?.pagination?.realtime, 'reconcile')
  app.replaceRows([])
  app.emit('patched', { ...initial, title: 'Hidden' })
  await new Promise(resolve => setImmediate(resolve))
  t.deepEqual(ref.getSnapshot().data, [])
  t.is(app.calls.length, 2)
})

it('cursor paginate: missing server-only inputs make a visible update rebuild', async t => {
  const { render, unmount, flush } = dom()
  const initialRows = makeRows(3).map(row => ({ ...row, title: `Item ${row.id}` }))
  const cursorApp = createCursorApp(initialRows)

  function List() {
    useQueryResult(
      cursorApp.figbird.q.items
        .where({ virtualStatus: 'visible' })
        .orderBy('rank', 'asc')
        .paginate({ pageSize: 3 }),
    )
    return null
  }

  render(
    <cursorApp.App>
      <React.Suspense fallback={<div>loading</div>}>
        <List />
      </React.Suspense>
    </cursorApp.App>,
  )
  await flush()

  const callsBeforePatch = cursorApp.calls.length
  const renamed = { ...initialRows[1]!, title: 'Renamed' }
  cursorApp.replaceRows(initialRows.map(row => (row.id === renamed.id ? renamed : row)))
  await flush(async () => {
    cursorApp.emit('patched', renamed)
    await new Promise(resolve => setTimeout(resolve, 20))
  })

  t.is(cursorApp.calls.length, callsBeforePatch + 1)
  unmount()
})

it('cursor paginate: an old in-flight page never leaks into a rebuilt prefix', async t => {
  const { render, unmount, flush, $ } = dom()
  const cursorApp = createCursorApp(makeRows(7))
  let loadMore: (() => void) | undefined

  function List() {
    const result = useQueryResult(cursorApp.figbird.q.items.paginate({ pageSize: 3 }))
    useLayoutEffect(() => {
      loadMore = result.loadMore
    })
    return <div className='items' data-ids={result.data.map(item => item.id).join(',')} />
  }

  render(
    <cursorApp.App>
      <React.Suspense fallback={<div>loading</div>}>
        <List />
      </React.Suspense>
    </cursorApp.App>,
  )
  await flush()

  const releaseOldPage = cursorApp.holdNextCursor('cursor:3')
  await flush(() => loadMore?.())
  t.is($('.items')?.getAttribute('data-ids'), '1,2,3')

  const inserted = { id: 99, rank: 0 }
  cursorApp.replaceRows([inserted, ...makeRows(7)])
  await flush(async () => {
    cursorApp.emit('created', inserted)
    await new Promise(resolve => setTimeout(resolve, 20))
  })

  // The rebuilt prefix asks for its own second page without waiting for the old request.
  t.is($('.items')?.getAttribute('data-ids'), '99,1,2,3,4,5')
  t.is(cursorApp.calls.filter(call => call.query.$after === 'cursor:3').length, 2)

  await flush(async () => {
    releaseOldPage()
    await new Promise(resolve => setTimeout(resolve, 20))
  })

  t.is($('.items')?.getAttribute('data-ids'), '99,1,2,3,4,5', 'the old response is dropped')
  unmount()
})

it('cursor paginate: reconnect rebuilds every loaded page from page zero', async t => {
  const { render, unmount, flush, $ } = dom()
  const cursorApp = createCursorApp(makeRows(7))
  let loadMore: (() => void) | undefined

  function List() {
    const result = useQueryResult(cursorApp.figbird.q.items.paginate({ pageSize: 3 }))
    useLayoutEffect(() => {
      loadMore = result.loadMore
    })
    return <div className='items' data-ids={result.data.map(item => item.id).join(',')} />
  }

  render(
    <cursorApp.App>
      <React.Suspense fallback={<div>loading</div>}>
        <List />
      </React.Suspense>
    </cursorApp.App>,
  )
  await flush()
  await flush(() => loadMore?.())

  cursorApp.replaceRows([{ id: 99, rank: 0 }, ...makeRows(7)])
  await flush(async () => {
    cursorApp.emitReconnect()
    await new Promise(resolve => setTimeout(resolve, 20))
  })

  t.is($('.items')?.getAttribute('data-ids'), '99,1,2,3,4,5')
  t.deepEqual(
    cursorApp.calls.slice(-2).map(call => call.query.$after),
    [null, 'cursor:3'],
  )
  unmount()
})

it('cursor paginate: hidden reconnect waits, then rebuilds on visibility', async t => {
  const { render, unmount, flush, $ } = dom()
  const visibility = fakeVisibility(false)
  const cursorApp = createCursorApp(makeRows(7), 3, { visibility: visibility.source })
  let loadMore: (() => void) | undefined

  function List() {
    const result = useQueryResult(cursorApp.figbird.q.items.paginate({ pageSize: 3 }))
    useLayoutEffect(() => {
      loadMore = result.loadMore
    })
    return <div className='items' data-ids={result.data.map(item => item.id).join(',')} />
  }

  render(
    <cursorApp.App>
      <React.Suspense fallback={<div>loading</div>}>
        <List />
      </React.Suspense>
    </cursorApp.App>,
  )
  await flush()
  await flush(() => loadMore?.())
  const baselineCalls = cursorApp.calls.length

  visibility.set(true)
  cursorApp.replaceRows([{ id: 99, rank: 0 }, ...makeRows(7)])
  cursorApp.emitReconnect()
  await new Promise(resolve => setTimeout(resolve, 20))

  t.is(cursorApp.calls.length, baselineCalls)
  t.is($('.items')?.getAttribute('data-ids'), '1,2,3,4,5,6')

  await flush(async () => {
    visibility.set(false)
    await new Promise(resolve => setTimeout(resolve, 20))
  })

  t.is($('.items')?.getAttribute('data-ids'), '99,1,2,3,4,5')
  t.is(cursorApp.calls.length, baselineCalls + 2)
  unmount()
})

it('cursor paginate: failed prefix rebuild stays atomic and retries its depth', async t => {
  const { render, unmount, flush, $ } = dom()
  const cursorApp = createCursorApp(makeRows(7), 3, { retry: false })
  let loadMore: (() => void) | undefined

  function List() {
    const result = useQueryResult(cursorApp.figbird.q.items.paginate({ pageSize: 3 }))
    useLayoutEffect(() => {
      loadMore = result.loadMore
    })
    return <div className='items' data-ids={result.data.map(item => item.id).join(',')} />
  }

  render(
    <cursorApp.App>
      <React.Suspense fallback={<div>loading</div>}>
        <List />
      </React.Suspense>
    </cursorApp.App>,
  )
  await flush()
  await flush(() => loadMore?.())

  const firstInserted = { id: 99, rank: 0 }
  cursorApp.failNextCursor('cursor:3')
  cursorApp.replaceRows([firstInserted, ...makeRows(7)])
  await flush(async () => {
    cursorApp.emit('created', firstInserted)
    await new Promise(resolve => setTimeout(resolve, 20))
  })

  t.is($('.items')?.getAttribute('data-ids'), '1,2,3,4,5,6')

  const secondInserted = { id: 100, rank: -1 }
  cursorApp.replaceRows([secondInserted, firstInserted, ...makeRows(7)])
  await flush(async () => {
    cursorApp.emit('created', secondInserted)
    await new Promise(resolve => setTimeout(resolve, 20))
  })

  t.is($('.items')?.getAttribute('data-ids'), '100,99,1,2,3,4')
  t.deepEqual(
    cursorApp.calls.slice(-2).map(call => call.query.$after),
    [null, 'cursor:3'],
  )
  unmount()
})

it('cursor paginate: failed prefix rebuild surfaces loadMoreError and loadMore retries it', async t => {
  const { render, unmount, flush, $ } = dom()
  const cursorApp = createCursorApp(makeRows(7), 3, { retry: false })
  let loadMore: (() => void) | undefined

  function List() {
    const result = useQueryResult(cursorApp.figbird.q.items.paginate({ pageSize: 3 }))
    useLayoutEffect(() => {
      loadMore = result.loadMore
    })
    return (
      <div
        className='items'
        data-ids={result.data.map(item => item.id).join(',')}
        data-load-more-error={result.loadMoreError?.message ?? ''}
      />
    )
  }

  render(
    <cursorApp.App>
      <React.Suspense fallback={<div>loading</div>}>
        <List />
      </React.Suspense>
    </cursorApp.App>,
  )
  await flush()
  await flush(() => loadMore?.())

  const inserted = { id: 99, rank: 0 }
  cursorApp.failNextCursor('cursor:3')
  cursorApp.replaceRows([inserted, ...makeRows(7)])
  await flush(async () => {
    cursorApp.emit('created', inserted)
    await new Promise(resolve => setTimeout(resolve, 20))
  })

  t.is($('.items')?.getAttribute('data-ids'), '1,2,3,4,5,6')
  t.is($('.items')?.getAttribute('data-load-more-error'), 'failed cursor:3')

  await flush(async () => {
    loadMore?.()
    await new Promise(resolve => setTimeout(resolve, 20))
  })

  t.is($('.items')?.getAttribute('data-ids'), '99,1,2,3,4,5')
  t.is($('.items')?.getAttribute('data-load-more-error'), '')
  t.deepEqual(
    cursorApp.calls.slice(-2).map(call => call.query.$after),
    [null, 'cursor:3'],
  )
  unmount()
})

it('cursor paginate: automatic fetch retry stays inside the frozen rebuild', async t => {
  const { render, unmount, flush, $ } = dom()
  const cursorApp = createCursorApp(makeRows(7), 3, { retry: 1, retryDelay: 0 })
  let loadMore: (() => void) | undefined

  function List() {
    const result = useQueryResult(cursorApp.figbird.q.items.paginate({ pageSize: 3 }))
    useLayoutEffect(() => {
      loadMore = result.loadMore
    })
    return <div className='items' data-ids={result.data.map(item => item.id).join(',')} />
  }

  render(
    <cursorApp.App>
      <React.Suspense fallback={<div>loading</div>}>
        <List />
      </React.Suspense>
    </cursorApp.App>,
  )
  await flush()
  await flush(() => loadMore?.())

  const inserted = { id: 99, rank: 0 }
  cursorApp.failNextCursor('cursor:3')
  cursorApp.replaceRows([inserted, ...makeRows(7)])
  await flush(async () => {
    cursorApp.emit('created', inserted)
    await new Promise(resolve => setTimeout(resolve, 20))
  })

  t.is($('.items')?.getAttribute('data-ids'), '99,1,2,3,4,5')
  t.deepEqual(
    cursorApp.calls.slice(-3).map(call => call.query.$after),
    [null, 'cursor:3', 'cursor:3'],
  )
  unmount()
})

test('cursor pagination: rejects a response that cannot continue safely', async t => {
  const feathers: FeathersClient = {
    service: () =>
      ({
        find: async () => ({ data: [], hasNextPage: true, endCursor: null }),
      }) as unknown as FeathersService,
  }
  const adapter = new FeathersAdapter(feathers, {
    pagination: { items: cursorPagination() },
  })
  const pageSource = adapter.pageSource('items')
  if (!pageSource) return t.fail('expected items to expose native pagination')

  await t.throwsAsync(pageSource.find(undefined, { limit: 10, includeTotal: false }), {
    message: /no endCursor/,
  })
})

const settle = () => new Promise(resolve => setTimeout(resolve, 20))

test('cursor paginate: loadMore after a refetch fetches the page again instead of reusing its old copy', async t => {
  const initialRows = makeRows(6).map(row => ({ ...row, title: `Item ${row.id}` }))
  const { figbird, calls, replaceRows } = createCursorApp(initialRows)
  t.teardown(() => figbird.dispose())
  const ref = figbird.query(figbird.q.items.orderBy('rank', 'asc').paginate({ pageSize: 3 }))
  t.teardown(ref.subscribe(() => {}))
  const titles = () => (ref.getSnapshot().data ?? []).map(item => item.title)
  await settle()
  ref.loadMore()
  await settle()
  t.is(titles().length, 6)

  replaceRows(initialRows.map(row => (row.id === 5 ? { ...row, title: 'Renamed' } : row)))
  ref.refetch()
  await settle()
  t.is(titles().length, 3)

  const callsBeforeLoadMore = calls.length
  ref.loadMore()
  await settle()
  t.is(calls.length, callsBeforeLoadMore + 1)
  t.deepEqual(titles().slice(3), ['Item 4', 'Renamed', 'Item 6'])
})

test('cursor paginate: a visible patch during a page refetch survives the older response', async t => {
  const initialRows = makeRows(6).map(row => ({ ...row, title: `Item ${row.id}` }))
  const { figbird, replaceRows, holdNextCursor, emit, emitReconnect } = createCursorApp(initialRows)
  t.teardown(() => figbird.dispose())
  const ref = figbird.query(figbird.q.items.orderBy('rank', 'asc').paginate({ pageSize: 3 }))
  t.teardown(ref.subscribe(() => {}))
  await settle()
  ref.loadMore()
  await settle()

  // The rebuild's second page reads its rows, then the response is held in flight.
  const release = holdNextCursor('cursor:3')
  emitReconnect()
  await settle()
  const renamed = { ...initialRows[4]!, title: 'Renamed' }
  replaceRows(initialRows.map(row => (row.id === renamed.id ? renamed : row)))
  emit('patched', renamed)
  await settle()
  release()
  await settle()

  t.false(ref.getSnapshot().isFetching)
  t.is(ref.getSnapshot().data?.[4]?.title, 'Renamed')
})

test('cursor findAll deduplicates rows that move across cursor pages and rejects cursor cycles', async t => {
  // 1) Row 1 moves from page 1 into page 2 during .all() walk -> must appear once.
  let rows = [
    { id: 1, rank: 1, title: 'a' },
    { id: 2, rank: 2, title: 'b' },
    { id: 3, rank: 3, title: 'c' },
  ]
  let pageCalls = 0
  const movingService = {
    async find(params: { query?: { $after?: string | null; $limit?: number } } = {}) {
      pageCalls++
      const after = params.query?.$after ?? null
      if (after === null) {
        // Move row 1 past cursor c1 before page 2 runs.
        rows = [
          { id: 2, rank: 2, title: 'b' },
          { id: 3, rank: 3, title: 'c' },
          { id: 1, rank: 4, title: 'a-moved' },
        ]
        return {
          data: [
            { id: 1, rank: 1, title: 'a' },
            { id: 2, rank: 2, title: 'b' },
          ],
          hasNextPage: true,
          endCursor: 'c1',
        }
      }
      return {
        data: [rows[1]!, rows[2]!],
        hasNextPage: false,
      }
    },
    on() {},
    off() {},
  }
  const adapter = new FeathersAdapter({ service: () => movingService } as never, {
    defaultPagination: cursorPagination({ maxPageSize: 2 }),
  })
  const result = await adapter.findAll('items')
  t.is(pageCalls, 2)
  t.deepEqual(
    result.data.map(item => (item as { id: number }).id),
    [1, 2, 3],
    'duplicate row across cursor pages must be deduplicated',
  )
  t.is(result.meta.total, 3)

  // 2) Multi-step cursor cycle (c1 -> c2 -> c1) must reject instead of looping forever.
  const cyclingService = {
    async find(params: { query?: { $after?: string | null } } = {}) {
      const after = params.query?.$after ?? null
      if (after === null) return { data: [{ id: 1 }], hasNextPage: true, endCursor: 'c1' }
      if (after === 'c1') return { data: [{ id: 2 }], hasNextPage: true, endCursor: 'c2' }
      return { data: [{ id: 3 }], hasNextPage: true, endCursor: 'c1' }
    },
    on() {},
    off() {},
  }
  const cyclingAdapter = new FeathersAdapter({ service: () => cyclingService } as never, {
    defaultPagination: cursorPagination({ maxPageSize: 1 }),
  })
  await t.throwsAsync(() => cyclingAdapter.findAll('items'), { message: /repeated cursor/ })
})

test('cursor paginate: rerun sequential reconcile ending on page 0 done clears hasMore', async t => {
  const initialRows = makeRows(6)
  const { figbird, replaceRows, holdNextCursor, emit, emitReconnect } = createCursorApp(
    initialRows,
    3,
    { cursorStability: false },
  )
  t.teardown(() => figbird.dispose())

  const ref = figbird.query(figbird.q.items.orderBy('rank', 'asc').paginate({ pageSize: 3 }))
  t.teardown(ref.subscribe(() => {}))
  await settle()
  ref.loadMore()
  await settle()
  t.is(ref.getSnapshot().data?.length, 6)

  // Start reconcile #1 (targetPages = 2) and hold page 1 (cursor:3) in flight.
  const releasePage1 = holdNextCursor('cursor:3')
  emitReconnect()
  await settle()

  // While page 1 of reconcile #1 is still in flight, shrink the list to 2 rows (done on page 0)
  // and trigger reconcile #2 (setting rerun = true). Page 0 settles with done before page 1.
  replaceRows(initialRows.slice(0, 2))
  emit('removed', initialRows[5]!)
  await settle()

  // Now release the old page 1 so #restartReconcile -> #advanceReconcile(0) finishes the rebuild.
  releasePage1()
  await settle()

  t.is(ref.getSnapshot().data?.length, 2)
  t.false(
    ref.getSnapshot().pagination?.hasMore,
    'hasMore must be false once rerun reconcile finishes on page 0 with done',
  )
})

test('cursor paginate: a patch outside the refetching page leaves the chain alone', async t => {
  const initialRows = makeRows(6).map(row => ({ ...row, title: `Item ${row.id}` }))
  const { figbird, calls, replaceRows, holdNextCursor, emit, emitReconnect } =
    createCursorApp(initialRows)
  t.teardown(() => figbird.dispose())
  const ref = figbird.query(figbird.q.items.orderBy('rank', 'asc').paginate({ pageSize: 3 }))
  t.teardown(ref.subscribe(() => {}))
  await settle()
  ref.loadMore()
  await settle()

  // Page zero has been refetched; the second page's response is held in flight.
  const release = holdNextCursor('cursor:3')
  emitReconnect()
  await settle()
  const callsDuringRefetch = calls.length
  const renamed = { ...initialRows[0]!, title: 'Renamed' }
  replaceRows(initialRows.map(row => (row.id === renamed.id ? renamed : row)))
  emit('patched', renamed)
  await settle()
  release()
  await settle()

  t.is(calls.length, callsDuringRefetch)
  t.deepEqual(
    ref.getSnapshot().data?.map(item => item.title),
    ['Renamed', 'Item 2', 'Item 3', 'Item 4', 'Item 5', 'Item 6'],
  )
})

test('cursor paginate: loadMore refetches a page whose request predates the refetched chain', async t => {
  const initialRows = makeRows(6).map(row => ({ ...row, title: `Item ${row.id}` }))
  const { figbird, replaceRows, holdNextCursor } = createCursorApp(initialRows)
  t.teardown(() => figbird.dispose())
  const ref = figbird.query(figbird.q.items.orderBy('rank', 'asc').paginate({ pageSize: 3 }))
  t.teardown(ref.subscribe(() => {}))
  await settle()

  // The second page reads its rows, then its response is held in flight.
  const release = holdNextCursor('cursor:3')
  ref.loadMore()
  await settle()
  replaceRows(initialRows.map(row => (row.id === 5 ? { ...row, title: 'Renamed' } : row)))
  ref.refetch()
  await settle()
  ref.loadMore()
  await settle()
  release()
  await settle()

  t.false(ref.getSnapshot().isFetching)
  t.is(ref.getSnapshot().data?.[4]?.title, 'Renamed')
})

test('cursor paginate: a patch to a row still arriving in a refetch survives the older response', async t => {
  const { figbird, replaceRows, holdNextCursor, emit } = createCursorApp([])
  t.teardown(() => figbird.dispose())
  const ref = figbird.query(figbird.q.items.orderBy('rank', 'asc').paginate({ pageSize: 3 }))
  t.teardown(ref.subscribe(() => {}))
  await settle()

  // The refetch for the new row reads it, then its response is held in flight.
  const release = holdNextCursor('start')
  const created = { id: 1, rank: 1, title: 'Item 1' }
  replaceRows([created])
  emit('created', created)
  await settle()
  const renamed = { ...created, title: 'Renamed' }
  replaceRows([renamed])
  emit('patched', renamed)
  await settle()
  release()
  await settle()

  t.false(ref.getSnapshot().isFetching)
  t.deepEqual(
    ref.getSnapshot().data?.map(item => item.title),
    ['Renamed'],
  )
})

test('cursor paginate: loadMore waits for a first page refetch instead of continuing from its old cursor', async t => {
  const initialRows = makeRows(5)
  const { figbird, replaceRows, holdNextCursor, emit } = createCursorApp(initialRows)
  t.teardown(() => figbird.dispose())
  const ref = figbird.query(figbird.q.items.orderBy('rank', 'asc').paginate({ pageSize: 3 }))
  t.teardown(ref.subscribe(() => {}))
  const ids = () => (ref.getSnapshot().data ?? []).map(item => item.id)
  await settle()

  // Removing the first row shifts every page; the first page's refetch is in flight.
  const release = holdNextCursor('start')
  replaceRows(initialRows.slice(1))
  emit('removed', initialRows[0]!)
  await settle()
  ref.loadMore()
  release()
  await settle()
  t.deepEqual(ids(), [2, 3, 4])

  ref.loadMore()
  await settle()
  t.deepEqual(ids(), [2, 3, 4, 5])
})

test('cursor paginate: loadMore after a refetch does not show the page fetched before it', async t => {
  const initialRows = makeRows(6).map(row => ({ ...row, title: `Item ${row.id}` }))
  const { figbird, replaceRows, holdNextCursor } = createCursorApp(initialRows)
  t.teardown(() => figbird.dispose())
  const ref = figbird.query(figbird.q.items.orderBy('rank', 'asc').paginate({ pageSize: 3 }))
  t.teardown(ref.subscribe(() => {}))
  const titles = () => (ref.getSnapshot().data ?? []).map(item => item.title)

  await settle()
  ref.loadMore()
  await settle()
  t.deepEqual(titles(), ['Item 1', 'Item 2', 'Item 3', 'Item 4', 'Item 5', 'Item 6'])

  // Refetch resets to page 0.
  replaceRows(initialRows.map(row => (row.id === 5 ? { ...row, title: 'Renamed' } : row)))
  ref.refetch()
  await settle()
  t.deepEqual(titles(), ['Item 1', 'Item 2', 'Item 3'])

  // The second page fetched before the refetch, ['Item 4', 'Item 5', 'Item 6'], must not
  // show while the refetched chain's own second page is in flight.
  const release = holdNextCursor('cursor:3')
  ref.loadMore()
  await settle()
  t.true(ref.getSnapshot().pagination?.isLoadingMore)
  t.deepEqual(titles(), ['Item 1', 'Item 2', 'Item 3'])

  release()
  await settle()
  t.false(ref.getSnapshot().pagination?.isLoadingMore)
  t.deepEqual(titles(), ['Item 1', 'Item 2', 'Item 3', 'Item 4', 'Renamed', 'Item 6'])
})

test('cursor paginate: a failed loadMore revalidation of a shared page cleans up relations', async t => {
  interface RelatedItem {
    id: number
    rank: number
    ownerId: number
  }
  interface Owner {
    id: number
    name: string
  }
  const relSchema = createSchema({
    services: {
      items: service<{ item: RelatedItem }>(),
      owners: service<{ item: Owner }>(),
    },
    relationships: {
      items: ({ one }) => ({
        owner: one({ sourceField: 'ownerId', destService: 'owners', destField: 'id' }),
      }),
    },
  })
  const rows: RelatedItem[] = [
    { id: 1, rank: 1, ownerId: 10 },
    { id: 2, rank: 2, ownerId: 10 },
    { id: 3, rank: 3, ownerId: 20 },
    { id: 4, rank: 4, ownerId: 20 },
  ]
  let failCursor2 = false
  const itemsService = {
    async find(params: FeathersParams = {}) {
      const q = (params.query ?? {}) as Record<string, unknown>
      const after = (q.$after as string | null) ?? null
      const limit = (q.$limit as number) ?? 2
      if (after === 'cursor:2' && failCursor2) {
        throw new Error('cursor:2 failed')
      }
      const start = after ? Number(after.slice('cursor:'.length)) : 0
      const data = rows.slice(start, start + limit)
      const end = start + data.length
      return {
        data,
        limit,
        hasPreviousPage: start > 0,
        hasNextPage: end < rows.length,
        startCursor: data.length > 0 ? `cursor:${start}` : null,
        endCursor: data.length > 0 ? `cursor:${end}` : null,
      }
    },
    on() {},
    off() {},
  }
  const ownersService = {
    async find(params: FeathersParams = {}) {
      const q = (params.query ?? {}) as Record<string, unknown>
      const idFilter = (q.id as { $in?: number[] } | undefined)?.$in ?? [10, 20]
      const all: Owner[] = [
        { id: 10, name: 'Ada' },
        { id: 20, name: 'Grace' },
      ]
      const data = all.filter(o => idFilter.includes(o.id))
      return { data, total: data.length, limit: 10, skip: 0 }
    },
    on() {},
    off() {},
  }
  const adapter = new FeathersAdapter(
    {
      service: name =>
        (name === 'items' ? itemsService : ownersService) as unknown as FeathersService,
    },
    { pagination: { items: cursorPagination({ cursorStability: 'ordering' }) } },
  )
  const figbird = new Figbird({
    schema: relSchema,
    adapter,
    retry: false,
    gcTime: 60_000,
    eventBatchInterval: 0,
    reconcileCooldown: 0,
  })
  t.teardown(() => figbird.dispose())

  const ref = figbird.query(
    figbird.q.items.orderBy('rank', 'asc').paginate({ pageSize: 2 }).related('owner'),
  )
  t.teardown(ref.subscribe(() => {}, { staleTime: 0 }))
  // The same list without the relation shares the chain's pages and loads the second.
  const plain = figbird.query(figbird.q.items.orderBy('rank', 'asc').paginate({ pageSize: 2 }))
  const unsubPlain = plain.subscribe(() => {})
  await settle()
  plain.loadMore()
  await settle()
  // Nothing holds the second page now, so opening it reads it again.
  unsubPlain()
  await settle()

  // loadMore() shows the cached page's rows (syncing owner 20), then its revalidation fails.
  failCursor2 = true
  ref.loadMore()
  await settle()

  t.is(ref.getSnapshot().pagination?.loadMoreError?.message, 'cursor:2 failed')
  t.deepEqual(
    ref.getSnapshot().data?.map(item => item.id),
    [1, 2],
  )
  // After popping the failed loadMore page, owner 20's relation query must have 0 subscribers.
  const ownerQueries = figbird.inspect().filter(q => q.serviceName === 'owners')
  t.true(
    ownerQueries.every(q => {
      const ids = (q.query?.id as { $in?: number[] } | undefined)?.$in ?? []
      return !ids.includes(20) || q.subscriberCount === 0
    }),
    'failed loadMore must re-sync relations and unsubscribe popped page relation queries',
  )

  // A refetched list loads the page again, without the earlier error.
  failCursor2 = false
  ref.refetch()
  await settle()
  ref.loadMore()
  await settle()
  t.is(ref.getSnapshot().error, null)
  t.deepEqual(
    ref.getSnapshot().data?.map(item => item.id),
    [1, 2, 3, 4],
  )
})

test('cursor pagination: a page response from before a refetch is not used by the next loadMore under staleTime Infinity', async t => {
  const rows = makeRows(6)
  const app = createCursorApp(rows, 2, { retry: false })
  t.teardown(() => app.figbird.dispose())

  const ref = app.figbird.query(
    app.figbird.q.items.orderBy('rank', 'asc').paginate({ pageSize: 2 }),
  )
  t.teardown(ref.subscribe(() => {}, { staleTime: Infinity }))
  await settle()
  t.deepEqual(
    ref.getSnapshot().data?.map(item => item.id),
    [1, 2],
  )

  // Start page 1 (cursor:2) and hold its stale [3, 4] response in flight.
  const releaseStale = app.holdNextCursor('cursor:2')
  ref.loadMore()
  await settle()

  // Insert a row at the front and manually refetch: page 0 drops page 1 and settles on [99, 1]
  // (still with endCursor 'cursor:2'), before the pre-refetch cursor:2 commits.
  app.replaceRows([{ id: 99, rank: 0, title: 'Top' }, ...rows])
  ref.refetch()
  await settle()
  t.deepEqual(
    ref.getSnapshot().data?.map(item => item.id),
    [99, 1],
  )

  // The pre-refetch cursor:2 response, [3, 4], lands after the refetch.
  releaseStale()
  await settle()

  // The next loadMore() fetches cursor:2 for the refetched chain.
  ref.loadMore()
  await settle()

  t.is(
    app.calls.filter(call => call.query.$after === 'cursor:2').length,
    2,
    'loadMore() must fetch cursor:2 instead of trusting the pre-refetch response',
  )
  t.deepEqual(
    ref.getSnapshot().data?.map(item => item.id),
    [99, 1, 2, 3],
  )
})

test('cursor paginate: a patch to a row arriving in a first loadMore survives the older response', async t => {
  const initialRows = makeRows(6).map(row => ({ ...row, title: `Item ${row.id}` }))
  const { figbird, replaceRows, holdNextCursor, emit } = createCursorApp(initialRows)
  t.teardown(() => figbird.dispose())
  const ref = figbird.query(figbird.q.items.orderBy('rank', 'asc').paginate({ pageSize: 3 }))
  t.teardown(ref.subscribe(() => {}))
  // Another list has the row cached, so its patch is known to keep its place.
  const all = figbird.query(figbird.q.items.orderBy('rank', 'asc').paginate({ pageSize: 9 }))
  t.teardown(all.subscribe(() => {}))
  await settle()

  // The second page reads its rows, then its response is held in flight.
  const release = holdNextCursor('cursor:3')
  ref.loadMore()
  await settle()
  const renamed = { ...initialRows[4]!, title: 'Renamed' }
  replaceRows(initialRows.map(row => (row.id === renamed.id ? renamed : row)))
  emit('patched', renamed)
  await settle()
  release()
  await settle()

  t.false(ref.getSnapshot().isFetching)
  t.is(ref.getSnapshot().data?.[4]?.title, 'Renamed')
})

test('cursor paginate: loadMore after a remount within staleTime is served from cache', async t => {
  const { figbird, calls } = createCursorApp(makeRows(6))
  t.teardown(() => figbird.dispose())
  const query = figbird.q.items.orderBy('rank', 'asc').paginate({ pageSize: 3 })
  const first = figbird.query(query)
  const unsubscribe = first.subscribe(() => {}, { staleTime: 60_000 })
  await settle()
  first.loadMore()
  await settle()
  unsubscribe()
  await settle()

  const ref = figbird.query(query)
  t.teardown(ref.subscribe(() => {}, { staleTime: 60_000 }))
  await settle()
  ref.loadMore()
  await settle()

  t.is(ref.getSnapshot().data?.length, 6)
  t.is(calls.length, 2)
})

test('a live projected cursor window reconnects only through page zero', async t => {
  const app = createCursorApp(makeRows(6))
  t.teardown(() => app.figbird.dispose())
  const ref = app.figbird.window(app.figbird.q.items.server(), {
    pageSize: 2,
    preloadPages: 0,
    maxPages: 3,
  })
  const range = { start: 0, end: 4 }
  t.teardown(ref.subscribe(() => {}, { range }))
  await flushTasks()
  t.is(ref.getSnapshot(range).data.size, 4)
  app.calls.length = 0
  const release = app.holdNextCursor('start')
  app.emitReconnect()
  await waitFor(() => app.calls.length > 0, 'reconnect')
  await flushTasks()
  const calls = app.calls.map(call => call.query.$after)
  release()
  await flushTasks()
  t.deepEqual(calls, [null])
  t.deepEqual(
    app.calls.map(call => call.query.$after),
    [null, 'cursor:2'],
  )
})
