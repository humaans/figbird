import { TestClock, flushTasks } from './clock.js'
import EventEmitter from 'events'
import test from 'ava'
import {
  FeathersAdapter,
  Figbird,
  createSchema,
  service,
  type RealtimeEventContext,
  type RetryDelay,
} from '../lib'
import { replicaOf } from '../lib/core/entityReplica'
import { FetchEventJournal, MAX_FETCH_JOURNAL_EVENTS } from '../lib/core/fetchRebase'
import type { ProcessedCacheEvent } from '../lib/core/queryTypes'
import { mockFeathers, waitFor, type TestItem } from './helpers'
import { deferred } from './mutation-test-helpers'

interface Note extends TestItem {
  id: number
  content: string
  rank: number
  updatedAt?: number
  computed?: string
}

const schema = createSchema({
  services: {
    notes: service<{ item: Note }>(),
  },
})

function createApp(
  data: Record<string, Note>,
  {
    eventBatchInterval = 0,
    retry,
    retryDelay,
    clock,
    isInvalidationEvent,
    pageSizeWhenFetchingAll,
  }: {
    eventBatchInterval?: number
    retry?: number | false
    retryDelay?: RetryDelay
    clock?: TestClock
    isInvalidationEvent?: (event: RealtimeEventContext) => boolean
    pageSizeWhenFetchingAll?: number
  } = {},
) {
  const feathers = mockFeathers({ notes: { data } }, { queryAwareFind: true })
  const figbird = new Figbird({
    schema,
    ...(clock ? { clock } : {}),
    adapter: new FeathersAdapter(feathers, {
      ...(isInvalidationEvent ? { isInvalidationEvent } : {}),
      ...(pageSizeWhenFetchingAll
        ? { defaultPageSizeWhenFetchingAll: pageSizeWhenFetchingAll }
        : {}),
    }),
    eventBatchInterval,
    reconcileCooldown: 0,
    reconnectJitter: 0,
    ...(retry !== undefined ? { retry } : {}),
    ...(retryDelay !== undefined ? { retryDelay } : {}),
  })
  return { figbird, notes: feathers.service('notes') }
}

test('failed fetches retry with backoff before exposing an error', async t => {
  const clock = new TestClock()
  const delays: Array<{ attempt: number; message: string }> = []
  const { figbird, notes } = createApp(
    { 1: { id: 1, content: 'one', rank: 1 } },
    {
      clock,
      retryDelay: (attempt, error) => {
        delays.push({ attempt, message: error.message })
        return attempt * 10
      },
    },
  )
  const find = notes.find.bind(notes)
  let failuresRemaining = 2
  notes.find = async params => {
    if (failuresRemaining-- > 0) {
      notes.counts.find++
      throw new Error('network down')
    }
    return find(params)
  }

  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  const observedStatuses: string[] = []
  const unsub = ref.subscribe(state => observedStatuses.push(state.status))

  await clock.advance(9)
  t.is(notes.counts.find, 1)
  await clock.advance(1)
  t.is(notes.counts.find, 2)
  await clock.advance(19)
  t.is(notes.counts.find, 2)
  await clock.advance(1)
  t.is(ref.getSnapshot()?.status, 'success')

  t.is(notes.counts.find, 3, 'the initial request plus two retries ran')
  t.deepEqual(delays, [
    { attempt: 1, message: 'network down' },
    { attempt: 2, message: 'network down' },
  ])
  t.false(observedStatuses.includes('error'), 'retryable failures stay internal')
  const stats = figbird.queryStore.getQueryStats(ref.hash())
  t.is(stats?.fetchCount, 3)
  t.is(stats?.errorCount, 2)
  unsub()
})

test('retry policy handles server errors, client errors, and per-query opt-out', async t => {
  const { figbird, notes } = createApp({}, { retry: 2, retryDelay: 0 })
  notes.find = async () => {
    notes.counts.find++
    throw Object.assign(new Error('server unavailable'), { code: 503 })
  }

  const retried = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  const unsubRetried = retried.subscribe(() => {})
  await waitFor(() => retried.getSnapshot()?.status === 'error', 'retry exhaustion')
  t.is(notes.counts.find, 3)
  t.is(retried.getSnapshot()?.error?.message, 'server unavailable')
  unsubRetried()

  notes.counts.find = 0
  notes.find = async () => {
    notes.counts.find++
    throw Object.assign(new Error('bad request'), { code: 400 })
  }
  const clientError = figbird.queryDesc({
    serviceName: 'notes',
    method: 'find',
    params: { query: { invalid: true } },
  })
  const unsubClientError = clientError.subscribe(() => {})
  await waitFor(() => clientError.getSnapshot()?.status === 'error', 'client error')
  t.is(notes.counts.find, 1)
  t.is(clientError.getSnapshot()?.error?.message, 'bad request')
  unsubClientError()

  notes.counts.find = 0
  notes.find = async () => {
    notes.counts.find++
    throw new Error('offline')
  }
  const noRetry = figbird.queryDesc(
    { serviceName: 'notes', method: 'find', params: { query: { disabled: true } } },
    { retry: false },
  )
  const unsubNoRetry = noRetry.subscribe(() => {})
  await waitFor(() => noRetry.getSnapshot()?.status === 'error', 'the opted-out failure')
  t.is(notes.counts.find, 1)
  unsubNoRetry()
})

test('a pending retry stops when the query loses its last subscriber', async t => {
  const clock = new TestClock()
  const { figbird, notes } = createApp({}, { clock, retry: 3, retryDelay: 20 })
  notes.find = async () => {
    notes.counts.find++
    throw new Error('offline')
  }

  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  const unsub = ref.subscribe(() => {})
  await flushTasks()
  unsub()
  await clock.advance(40)

  t.is(notes.counts.find, 1)
  t.is(ref.getSnapshot()?.status, 'error')
})

function ids(data: unknown): number[] {
  return (data as Note[]).map(note => note.id)
}

function processedEvent(itemId: number): ProcessedCacheEvent {
  return {
    mode: 'server',
    source: 'realtime',
    serviceName: 'notes',
    type: 'patched',
    item: { id: itemId },
    previousItem: null,
    itemId: String(itemId),
  }
}

test('lane projections keep the realtime batch atomic', async t => {
  const { figbird, notes } = createApp(
    {
      1: { id: 1, content: 'one', rank: 1, updatedAt: 1 },
      2: { id: 2, content: 'two', rank: 2, updatedAt: 1 },
    },
    { eventBatchInterval: 30 },
  )
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  const snapshots: string[][] = []
  const unsub = ref.subscribe(state => {
    if (state.status === 'success') {
      snapshots.push((state.data as Note[]).map(note => note.content))
    }
  })
  await waitFor(() => ref.getSnapshot()?.status === 'success', 'the initial find')

  let resolvePatch!: (item: TestItem) => void
  const patchGate = new Promise<TestItem>(resolve => {
    resolvePatch = resolve
  })
  notes.patch = () => patchGate
  const pending = figbird.mutateDesc({
    serviceName: 'notes',
    method: 'patch',
    id: 1,
    data: { content: 'optimistic' },
    optimistic: true,
  })
  snapshots.length = 0

  notes.emit('patched', { id: 1, content: 'server lane', rank: 1, updatedAt: 2 })
  notes.emit('patched', { id: 2, content: 'server peer', rank: 2, updatedAt: 2 })
  t.is(snapshots.length, 0, 'neither half of the batch is observable early')

  await waitFor(() => snapshots.length > 0, 'the realtime batch')
  t.deepEqual(snapshots, [['optimistic', 'server peer']])

  resolvePatch({ id: 1, content: 'server ack', rank: 1, updatedAt: 3 })
  await pending
  unsub()
})

test('journal overflow invalidates only cursors that exceed the event limit', t => {
  const journal = new FetchEventJournal(3)
  const olderFetch = journal.begin('notes')
  journal.record([processedEvent(1), processedEvent(2)])
  const newerFetch = journal.begin('notes')

  journal.record([processedEvent(3), processedEvent(4)])

  t.true(journal.read(olderFetch).overflowed)
  const newerSnapshot = journal.read(newerFetch)
  t.false(newerSnapshot.overflowed)
  t.deepEqual(
    newerSnapshot.events.map(event => event.itemId),
    ['3', '4'],
  )
  journal.end(olderFetch)
  journal.record([processedEvent(5)])
  t.deepEqual(
    journal.read(newerFetch).events.map(event => event.itemId),
    ['3', '4', '5'],
  )
  journal.record([processedEvent(6)])
  t.true(journal.read(newerFetch).overflowed, 'overflow begins only after the capacity boundary')
  journal.end(newerFetch)
  const nextFetch = journal.begin('notes')
  t.deepEqual(journal.read(nextFetch), { events: [], overflowed: false })
  t.true(journal.read(newerFetch).overflowed, 'released cursors cannot read a new journal')
  journal.record([processedEvent(7)])
  t.deepEqual(
    journal.read(nextFetch).events.map(event => event.itemId),
    ['7'],
  )
  journal.clear()
  t.true(journal.read(nextFetch).overflowed)
})

test('a created event that lands during a find survives the stale response', async t => {
  const { figbird, notes } = createApp({ 1: { id: 1, content: 'one', rank: 1 } })
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  const unsub = ref.subscribe(() => {})
  await waitFor(() => ref.getSnapshot()?.status === 'success', 'the initial find')

  notes.setDelay(40)
  ref.refetch()
  await waitFor(() => notes.counts.find === 2, 'the delayed refetch to start')
  const created = { id: 2, content: 'two', rank: 2 }
  notes.data = { ...notes.data, 2: created }
  notes.emit('created', created)

  await waitFor(
    () => ref.getSnapshot()?.status === 'success' && !ref.getSnapshot()?.isFetching,
    'the trailing reconciliation',
  )
  t.deepEqual(ids(ref.getSnapshot()!.data), [1, 2])
  unsub()
})

test('a subscriber joining a pending in-flight query does not start a second fetch', async t => {
  const feathers = mockFeathers(
    { notes: { data: { 1: { id: 1, content: 'one', rank: 1 } } } },
    { queryAwareFind: true },
  )
  const socket = new EventEmitter()
  Object.assign(feathers, { io: socket })
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    eventBatchInterval: 0,
    reconcileCooldown: 0,
    // Keep the reconnect sweep out of the way: the reconnect only marks queries pending.
    reconnectJitter: [60_000, 60_000],
  })
  const notes = feathers.service('notes')
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  const unsub = ref.subscribe(() => {})
  await waitFor(() => ref.getSnapshot()?.status === 'success', 'the initial find')

  notes.setDelay(40)
  ref.refetch()
  await waitFor(() => notes.counts.find === 2, 'the delayed refetch to start')
  // The server changes after the in-flight fetch read it; only the follow-up sees it.
  notes.data = { 1: { id: 1, content: 'changed', rank: 1 } }
  socket.emit('reconnect')

  const unsubSecond = ref.subscribe(() => {})
  t.is(notes.counts.find, 2, 'the pending reconcile waits for the in-flight fetch')

  await waitFor(() => notes.counts.find === 3, 'the follow-up fetch')
  await waitFor(() => !ref.getSnapshot()?.isFetching, 'the follow-up to settle')
  t.is(notes.counts.find, 3)
  t.deepEqual(ref.getSnapshot()?.data, [{ id: 1, content: 'changed', rank: 1 }])
  unsub()
  unsubSecond()
  figbird.dispose()
})

test('a removed event that lands during a find is not resurrected', async t => {
  const { figbird, notes } = createApp({ 1: { id: 1, content: 'one', rank: 1 } })
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  const unsub = ref.subscribe(() => {})
  await waitFor(() => ref.getSnapshot()?.status === 'success', 'the initial find')

  notes.setDelay(40)
  ref.refetch()
  await waitFor(() => notes.counts.find === 2, 'the delayed refetch to start')
  const removed = notes.data[1]!
  notes.data = {}
  notes.emit('removed', removed)

  await waitFor(
    () => ref.getSnapshot()?.status === 'success' && !ref.getSnapshot()?.isFetching,
    'the trailing reconciliation',
  )
  t.deepEqual(ids(ref.getSnapshot()!.data), [])
  unsub()
})

test('a complete-set refetch does not delete a row created during the fetch', async t => {
  const { figbird, notes } = createApp({ 1: { id: 1, content: 'one', rank: 1 } })
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' }, { allPages: true })
  const processed: ProcessedCacheEvent[] = []
  const unsubProcessed = figbird.queryStore.subscribeToProcessedEvents(event => {
    processed.push(event)
  })
  const unsub = ref.subscribe(() => {})
  await waitFor(() => ref.getSnapshot()?.status === 'success', 'the initial complete fetch')

  notes.setDelay(40)
  ref.refetch()
  await waitFor(() => notes.counts.find === 2, 'the delayed complete refetch to start')
  const created = { id: 2, content: 'two', rank: 2 }
  notes.data = { ...notes.data, 2: created }
  notes.emit('created', created)

  await waitFor(
    () => ref.getSnapshot()?.status === 'success' && !ref.getSnapshot()?.isFetching,
    'the complete-set trailing reconciliation',
  )
  t.true(figbird.getState().get('notes')!.entities.has('2'))
  t.true(ids(ref.getSnapshot()!.data).includes(2))
  t.false(processed.some(event => event.type === 'removed' && event.itemId === '2'))
  unsub()
  unsubProcessed()
})

test('a create landing between findAll pages does not duplicate rows', async t => {
  const feathers = mockFeathers({
    notes: {
      data: {
        10: { id: 10, content: 'ten', rank: 10 },
        11: { id: 11, content: 'eleven', rank: 11 },
        12: { id: 12, content: 'twelve', rank: 12 },
        13: { id: 13, content: 'thirteen', rank: 13 },
      },
    },
  })
  const notes = feathers.service('notes')
  const find = notes.find.bind(notes)
  notes.find = async params => {
    const page = await find(params)
    if (notes.counts.find === 1) {
      notes.data = { ...notes.data, 5: { id: 5, content: 'five', rank: 5 } }
    }
    return page
  }
  const adapter = new FeathersAdapter(feathers, { defaultPageSizeWhenFetchingAll: 2 })

  // Row 5 sorts before the pages already read; its created event delivers it.
  const result = await adapter.findAll('notes')
  t.deepEqual(ids(result.data), [10, 11, 12, 13])
})

test('a findAll page of only repeated rows does not end the walk while the total says more', async t => {
  const feathers = mockFeathers({
    notes: {
      data: {
        10: { id: 10, content: 'ten', rank: 10 },
        11: { id: 11, content: 'eleven', rank: 11 },
        12: { id: 12, content: 'twelve', rank: 12 },
        13: { id: 13, content: 'thirteen', rank: 13 },
      },
    },
  })
  const notes = feathers.service('notes')
  const find = notes.find.bind(notes)
  notes.find = async params => {
    const page = await find(params)
    if (notes.counts.find === 1) {
      notes.data = {
        ...notes.data,
        5: { id: 5, content: 'five', rank: 5 },
        6: { id: 6, content: 'six', rank: 6 },
      }
    }
    return page
  }
  const adapter = new FeathersAdapter(feathers, { defaultPageSizeWhenFetchingAll: 2 })

  // A page's worth of creates ahead of the offset repeats the whole first page.
  const result = await adapter.findAll('notes')
  t.deepEqual(ids(result.data), [10, 11, 12, 13])
})

test('a remove landing between findAll pages does not delete the skipped row', async t => {
  const { figbird, notes } = createApp(
    {
      1: { id: 1, content: 'one', rank: 1 },
      2: { id: 2, content: 'two', rank: 2 },
      3: { id: 3, content: 'three', rank: 3 },
      4: { id: 4, content: 'four', rank: 4 },
    },
    { pageSizeWhenFetchingAll: 2 },
  )
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' }, { allPages: true })
  const processed: ProcessedCacheEvent[] = []
  const unsubProcessed = figbird.queryStore.subscribeToProcessedEvents(event => {
    processed.push(event)
  })
  const unsub = ref.subscribe(() => {})
  await waitFor(() => ref.getSnapshot()?.status === 'success', 'the initial complete fetch')

  // Removing row 1 after the refetch's first page shifts row 3 onto the page
  // already read, so the next `$skip` steps over it.
  const find = notes.find.bind(notes)
  const firstRefetchPage = notes.counts.find + 1
  notes.find = async params => {
    const page = await find(params)
    if (notes.counts.find === firstRefetchPage) {
      const removed = notes.data[1]!
      notes.data = { ...notes.data }
      delete notes.data[1]
      notes.emit('removed', removed)
    }
    return page
  }
  ref.refetch()

  await waitFor(
    () => ref.getSnapshot()?.status === 'success' && !ref.getSnapshot()?.isFetching,
    'the complete refetch',
  )
  t.deepEqual(ids(ref.getSnapshot()!.data), [2, 3, 4])
  t.true(figbird.getState().get('notes')!.entities.has('3'))
  t.false(processed.some(event => event.type === 'removed' && event.itemId === '3'))
  unsub()
  unsubProcessed()
})

test('a remove and an append landing between findAll pages do not delete the skipped row', async t => {
  const { figbird, notes } = createApp(
    {
      1: { id: 1, content: 'one', rank: 1 },
      2: { id: 2, content: 'two', rank: 2 },
      3: { id: 3, content: 'three', rank: 3 },
      4: { id: 4, content: 'four', rank: 4 },
    },
    { pageSizeWhenFetchingAll: 2 },
  )
  const ref = figbird.queryDesc(
    { serviceName: 'notes', method: 'find', params: { query: { $sort: { rank: 1 } } } },
    { allPages: true },
  )
  const processed: ProcessedCacheEvent[] = []
  const unsubProcessed = figbird.queryStore.subscribeToProcessedEvents(event => {
    processed.push(event)
  })
  const unsub = ref.subscribe(() => {})
  await waitFor(() => ref.getSnapshot()?.status === 'success', 'the initial complete fetch')

  // Removing row 1 and appending row 5 after the refetch's first page keeps the
  // total and the row count equal with no row repeated, yet the next `$skip`
  // steps over row 3.
  const find = notes.find.bind(notes)
  const firstRefetchPage = notes.counts.find + 1
  notes.find = async params => {
    const page = await find(params)
    if (notes.counts.find === firstRefetchPage) {
      const removed = notes.data[1]!
      const created = { id: 5, content: 'five', rank: 5 }
      notes.data = { ...notes.data, 5: created }
      delete notes.data[1]
      notes.emit('removed', removed)
      notes.emit('created', created)
    }
    return page
  }
  ref.refetch()

  await waitFor(
    () => ref.getSnapshot()?.status === 'success' && !ref.getSnapshot()?.isFetching,
    'the complete refetch',
  )
  t.deepEqual(ids(ref.getSnapshot()!.data), [2, 3, 4, 5])
  t.true(figbird.getState().get('notes')!.entities.has('3'))
  t.false(processed.some(event => event.type === 'removed' && event.itemId === '3'))
  unsub()
  unsubProcessed()
})

test('a rejected lookup of unlisted rows does not fail the complete refetch', async t => {
  const { figbird, notes } = createApp({
    1: { id: 1, content: 'one', rank: 1 },
    2: { id: 2, content: 'two', rank: 2 },
  })
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' }, { allPages: true })
  const unsub = ref.subscribe(() => {})
  await waitFor(() => ref.getSnapshot()?.status === 'success', 'the initial complete fetch')

  // Row 2 was removed out of band; a strict query schema rejects the id lookup.
  delete notes.data[2]
  const find = notes.find.bind(notes)
  notes.find = async params => {
    if ((params?.query as Record<string, unknown> | undefined)?.id) {
      throw new Error('query schema rejects id')
    }
    return find(params)
  }
  ref.refetch()

  await waitFor(
    () => ref.getSnapshot()?.status === 'success' && !ref.getSnapshot()?.isFetching,
    'the complete refetch',
  )
  t.is(ref.getSnapshot()?.error ?? null, null)
  t.deepEqual(ids(ref.getSnapshot()!.data), [1], 'the list shows the rows the server returned')
  unsub()
})

test('findAll terminates when the service ignores $skip', async t => {
  const feathers = mockFeathers({
    notes: {
      data: {
        1: { id: 1, content: 'one', rank: 1 },
        2: { id: 2, content: 'two', rank: 2 },
        3: { id: 3, content: 'three', rank: 3 },
      },
    },
  })
  const notes = feathers.service('notes')
  const find = notes.find.bind(notes)
  notes.find = async params => {
    if (notes.counts.find >= 20) throw new Error('findAll kept paging')
    return find({ ...params, query: { ...params?.query, $skip: 0 } })
  }
  const adapter = new FeathersAdapter(feathers, { defaultPageSizeWhenFetchingAll: 2 })

  // The repeated page ends the walk; the store looks up rows it never reached.
  const result = await adapter.findAll('notes')
  t.deepEqual(ids(result.data), [1, 2])
  t.is(notes.counts.find, 2)
})

test('findAll reads a busy service that creates rows during every walk', async t => {
  const feathers = mockFeathers({
    notes: {
      data: {
        1: { id: 1, content: 'one', rank: 1 },
        2: { id: 2, content: 'two', rank: 2 },
        3: { id: 3, content: 'three', rank: 3 },
        4: { id: 4, content: 'four', rank: 4 },
      },
    },
  })
  const notes = feathers.service('notes')
  const find = notes.find.bind(notes)
  // Every page lands alongside a create, so the total never holds still.
  notes.find = async params => {
    const page = await find(params)
    const id = 100 + notes.counts.find
    notes.data = { ...notes.data, [id]: { id, content: 'new', rank: id } }
    return page
  }
  const adapter = new FeathersAdapter(feathers, { defaultPageSizeWhenFetchingAll: 2 })

  const result = await adapter.findAll('notes')
  const read = ids(result.data)
  t.deepEqual(read.slice(0, 4), [1, 2, 3, 4])
  t.is(new Set(read).size, read.length, 'no row is read twice')
})

test('findAll accepts a service that ignores paging and returns every row', async t => {
  const feathers = mockFeathers({
    notes: {
      data: {
        1: { id: 1, content: 'one', rank: 1 },
        2: { id: 2, content: 'two', rank: 2 },
        3: { id: 3, content: 'three', rank: 3 },
      },
    },
  })
  const notes = feathers.service('notes')
  const find = notes.find.bind(notes)
  // paginate: false and no $limit/$skip support: a bare array of everything.
  notes.find = (async () => (await find({ query: {} })).data) as never

  // With a page size the first page overfills it; without one, a bare array's page
  // size is its own length, so only the repeat on the next page ends the walk.
  for (const options of [{ defaultPageSizeWhenFetchingAll: 2 }, {}]) {
    const result = await new FeathersAdapter(feathers, options).findAll('notes')
    t.deepEqual(ids(result.data), [1, 2, 3])
  }
})

test('a local answer committing after a root refetch reads the refetched root', async t => {
  // A find answered from the materialized service computes its rows, awaits, then
  // commits. A root refetch committing in that gap skips the still-loading find, so
  // the find must read the root again rather than commit the rows it computed. The
  // gap is one microtask; starting the find 0..20 microtasks after the root's
  // response is released lands one start in it, whatever the root's chain length.
  for (let delay = 0; delay <= 20; delay++) {
    const { figbird, notes } = createApp({ 1: { id: 1, content: 'one', rank: 1 } })
    const root = figbird.queryDesc({ serviceName: 'notes', method: 'find' }, { allPages: true })
    const unsubRoot = root.subscribe(() => {})
    await waitFor(() => root.getSnapshot()?.status === 'success', 'the materializing fetch')

    notes.data = { ...notes.data, 2: { id: 2, content: 'two', rank: 2 } }
    const find = notes.find.bind(notes)
    let release!: () => void
    const released = new Promise<void>(resolve => (release = resolve))
    notes.find = async params => {
      const page = await find(params)
      await released
      return page
    }
    root.refetch()
    await flushTasks()

    release()
    for (let i = 0; i < delay; i++) await null
    const local = figbird.queryDesc({
      serviceName: 'notes',
      method: 'find',
      params: { query: { $sort: { rank: 1 } } },
    })
    // Like a render-time read: the fetch starts before anyone subscribes, so no
    // follow-up fetch repairs a stale commit.
    local.ensureFresh()
    await waitFor(() => !root.getSnapshot()?.isFetching, 'the root refetch')
    await flushTasks()
    const unsubLocal = local.subscribe(() => {})

    t.deepEqual(ids(local.getSnapshot()!.data), [1, 2], `started ${delay} microtasks later`)
    unsubLocal()
    unsubRoot()
    figbird.dispose()
  }
})

test('a provable window merge survives an older reconcile response', async t => {
  const { figbird, notes } = createApp({
    1: { id: 1, content: 'one', rank: 1 },
    2: { id: 2, content: 'two', rank: 2 },
    3: { id: 3, content: 'three', rank: 3 },
  })
  const ref = figbird.queryDesc({
    serviceName: 'notes',
    method: 'find',
    params: { query: { $sort: { rank: 1 }, $limit: 2 } },
  })
  const unsub = ref.subscribe(() => {})
  await waitFor(() => ref.getSnapshot()?.status === 'success', 'the initial window')

  notes.setDelay(40)
  const moved = { id: 1, content: 'one moved', rank: 4, updatedAt: 2 }
  notes.data = { ...notes.data, 1: moved }
  notes.emit('patched', moved)
  await waitFor(() => notes.counts.find === 2, 'the reconcile fetch to start')

  const created = { id: 5, content: 'between', rank: 1.5, updatedAt: 3 }
  notes.data = { ...notes.data, 5: created }
  notes.emit('created', created)

  await waitFor(
    () => ref.getSnapshot()?.status === 'success' && !ref.getSnapshot()?.isFetching,
    'the final window reconciliation',
  )
  t.deepEqual(ids(ref.getSnapshot()!.data), [5, 2])
  unsub()
})

test('a mutation acknowledgement survives an in-flight complete-set fetch', async t => {
  const { figbird, notes } = createApp({ 1: { id: 1, content: 'one', rank: 1 } })
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' }, { allPages: true })
  const unsub = ref.subscribe(() => {})
  await waitFor(() => ref.getSnapshot()?.status === 'success', 'the initial complete fetch')

  notes.setDelay(40)
  ref.refetch()
  await waitFor(() => notes.counts.find === 2, 'the delayed complete refetch to start')
  await figbird.mutateDesc({
    serviceName: 'notes',
    method: 'create',
    data: { id: 2, content: 'mutation', rank: 2 },
  })

  await waitFor(
    () => ref.getSnapshot()?.status === 'success' && !ref.getSnapshot()?.isFetching,
    'the mutation trailing reconciliation',
  )
  t.true(figbird.getState().get('notes')!.entities.has('2'))
  t.true(ids(ref.getSnapshot()!.data).includes(2))
  unsub()
})

test('snapshot fetches ignore pending mutations while protecting their canonical entities', async t => {
  const original = { id: 1, content: 'original', rank: 1 }
  const { figbird, notes } = createApp({ 1: original })
  t.teardown(() => figbird.dispose())
  const live = figbird.queryDesc({ serviceName: 'notes', method: 'get', resourceId: 1 })
  t.teardown(live.subscribe(() => {}))
  await waitFor(() => live.getSnapshot()?.status === 'success', 'the live entity')

  const acknowledgement = deferred<Note>()
  notes.patch = () => acknowledgement.promise
  const pendingWrite = figbird.m.notes.patch(1, { content: 'optimistic' })
  await flushTasks()

  const snapshot = figbird.queryDesc(
    { serviceName: 'notes', method: 'find' },
    { realtime: 'disabled' },
  )
  t.teardown(snapshot.subscribe(() => {}))
  await waitFor(() => snapshot.getSnapshot()?.status === 'success', 'the snapshot fetch')
  t.deepEqual(snapshot.getSnapshot()?.data, [original])
  t.like(live.getSnapshot()?.data, { content: 'optimistic' })
  t.like(figbird.getState().get('notes')?.entities.get('1'), { content: 'optimistic' })

  acknowledgement.resolve({ ...original, content: 'confirmed' })
  await pendingWrite
  await flushTasks()
  t.deepEqual(snapshot.getSnapshot()?.data, [original], 'settlement leaves the snapshot intact')
  t.like(live.getSnapshot()?.data, { content: 'confirmed' })
  t.is(notes.counts.find, 1, 'snapshot queries are not deferred for settlement refetches')
})

for (const source of ['mutation', 'realtime'] as const) {
  for (const projection of ['select', 'server'] as const) {
    test(`a ${source} removal survives a stale ${projection} list and a failed retry`, async t => {
      const clock = new TestClock()
      const original = { id: 1, content: 'deleted', rank: 1 }
      const kept = { id: 2, content: 'computed', rank: 2 }
      const { figbird, notes } = createApp(
        { 1: original },
        { clock, eventBatchInterval: 100, retry: false },
      )
      t.teardown(() => figbird.dispose())
      const gate = deferred<void>()
      let attempts = 0
      notes.find = async () => {
        if (++attempts > 1) throw new Error('refresh failed')
        await gate.promise
        return { data: [original, kept], total: 2, limit: 10, skip: 0 }
      }
      const ref = figbird.query(
        projection === 'select'
          ? figbird.q.notes.where({ $select: ['id', 'content', 'rank'] })
          : figbird.q.notes.server(),
      )
      const seen: number[] = []
      t.teardown(
        ref.subscribe(state => {
          if (state.data) seen.push(...state.data.map(row => row.id))
        }),
      )
      await flushTasks()
      if (source === 'mutation') {
        notes.remove = async () => original
        await figbird.m.notes.confirmed.remove(1)
      } else notes.emit('removed', { id: 1 })
      notes.emit('patched', { ...kept, content: 'raw' })
      gate.resolve()
      await clock.advance(100)
      t.is(attempts, 2)
      t.false(seen.includes(1))
      t.deepEqual(ref.getSnapshot().data, [kept])
      t.is(ref.rootMetadata().total, 1)
      t.is(ref.getSnapshot().error?.message, 'refresh failed')
    })
  }
}

for (const projection of ['select', 'server'] as const) {
  for (const succeeds of [true, false]) {
    test(`an incoming ${projection} list keeps its answer until removal ${succeeds ? 'succeeds' : 'fails'}`, async t => {
      const original = { id: 1, content: 'deleted', rank: 1 }
      const { figbird, notes } = createApp({ 1: original }, { retry: false })
      t.teardown(() => figbird.dispose())
      const detail = figbird.query(figbird.q.notes.get(1))
      t.teardown(detail.subscribe(() => {}))
      await flushTasks()
      const gate = deferred<Note>()
      notes.remove = () => gate.promise
      const removing = figbird.m.notes.remove(1)
      let attempts = 0
      notes.find = async () => {
        if (++attempts > 1) throw new Error('refresh failed')
        return { data: [original], total: 1, limit: 10, skip: 0 }
      }
      const ref = figbird.query(
        projection === 'select'
          ? figbird.q.notes.where({ $select: ['id', 'content', 'rank'] })
          : figbird.q.notes.server(),
      )
      t.teardown(ref.subscribe(() => {}))
      await flushTasks()
      t.deepEqual(ref.getSnapshot().data, [original])
      t.is(ref.rootMetadata().total, 1)
      if (succeeds) {
        gate.resolve(original)
        await removing
      } else {
        gate.reject(new Error('rejected'))
        await t.throwsAsync(removing, { message: 'rejected' })
      }
      await flushTasks()
      t.is(ref.getSnapshot().error?.message, 'refresh failed')
      t.deepEqual(ref.getSnapshot().data, succeeds ? [] : [original])
      t.is(ref.rootMetadata().total, succeeds ? 0 : 1)
    })
  }

  test(`a ${projection} list keeps the server's replacement for a deleted ID`, async t => {
    const { figbird, notes } = createApp({}, { retry: false })
    t.teardown(() => figbird.dispose())
    const gate = deferred<void>()
    const replacement = { id: 1, content: 'new', updatedAt: 2, rank: 1 }
    let attempts = 0
    notes.find = async () => {
      if (++attempts > 1) throw new Error('refresh failed')
      await gate.promise
      return { data: [replacement], total: 1, limit: 10, skip: 0 }
    }
    const ref = figbird.query(
      projection === 'select'
        ? figbird.q.notes.where({ $select: ['id', 'content', 'updatedAt', 'rank'] })
        : figbird.q.notes.server(),
    )
    t.teardown(ref.subscribe(() => {}))
    await flushTasks()
    notes.emit('removed', { id: 1, content: 'old', updatedAt: 1 })
    notes.emit('created', replacement)
    gate.resolve()
    await flushTasks()
    t.deepEqual(ref.getSnapshot().data, [replacement])
    t.is(ref.rootMetadata().total, 1)
    t.is(ref.getSnapshot().error?.message, 'refresh failed')
  })
}

test('a discarded projected get honors a queued manual refresh even while hidden', async t => {
  const feathers = mockFeathers({ notes: { data: {} } })
  const notes = feathers.service('notes')
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    eventBatchInterval: 0,
    clock: new TestClock(),
    visibility: { isHidden: () => true, onChange: () => () => {} },
    retry: false,
  })
  t.teardown(() => figbird.dispose())
  const gate = deferred<void>()
  let attempts = 0
  notes.get = async () => {
    if (++attempts > 1) throw new Error('gone')
    await gate.promise
    return { id: 1, content: 'deleted', rank: 1 }
  }
  const ref = figbird.query(figbird.q.notes.get(1).where({ $select: ['id', 'content'] }))
  const seen: unknown[] = []
  t.teardown(
    ref.subscribe(state => {
      if (state.data) seen.push(state.data)
    }),
  )
  await flushTasks()
  notes.emit('removed', { id: 1 })
  ref.refetch()
  gate.resolve()
  await flushTasks()
  t.is(attempts, 2)
  t.deepEqual(seen, [])
  t.is(ref.getSnapshot().error?.message, 'gone')
})

test('an overlapping deletion makes an ID-less projection wait for a fresh list', async t => {
  const { figbird, notes } = createApp({}, { retry: false })
  t.teardown(() => figbird.dispose())
  const gate = deferred<void>()
  let attempts = 0
  notes.find = async () => {
    if (++attempts > 1) return { data: [], total: 0, limit: 10, skip: 0 }
    await gate.promise
    return { data: [{ content: 'deleted' }], total: 1, limit: 10, skip: 0 }
  }
  const ref = figbird.query(figbird.q.notes.where({ $select: ['content'] }))
  const seen: unknown[] = []
  t.teardown(
    ref.subscribe(state => {
      if (state.data) seen.push(...state.data)
    }),
  )
  await flushTasks()
  notes.emit('removed', { id: 1 })
  gate.resolve()
  await flushTasks()
  t.deepEqual(seen, [])
  t.deepEqual(ref.getSnapshot().data, [])
  t.is(attempts, 2)
})

test('snapshot and fetch-owned queries retain their own fetched rows', async t => {
  const original = { id: 1, content: 'original', rank: 1, updatedAt: 1 }
  const { figbird, notes } = createApp({ 1: original })
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' }, { realtime: 'disabled' })
  const unsub = ref.subscribe(() => {})
  await waitFor(() => ref.getSnapshot()?.status === 'success', 'the initial snapshot')

  notes.setDelay(40)
  ref.refetch()
  await waitFor(() => notes.counts.find === 2, 'the delayed snapshot fetch to start')
  const patched = { ...original, content: 'patched', updatedAt: 2 }
  notes.data = { 1: patched }
  notes.emit('patched', patched)

  await waitFor(() => !ref.getSnapshot()?.isFetching, 'the snapshot fetch to settle')
  t.is((ref.getSnapshot()!.data as Note[])[0]!.content, 'original')
  t.is((figbird.getState().get('notes')!.entities.get('1') as Note).content, 'patched')
  t.is(notes.counts.find, 2)
  unsub()

  for (const strategy of ['explicit-refetch', 'server-authoritative'] as const) {
    for (const event of ['created', 'patched', 'removed']) {
      const { figbird, notes } = createApp({})
      const pending: Array<(rows: Note[]) => void> = []
      notes.find = () =>
        new Promise(resolve => {
          pending.push(rows => resolve({ data: rows, total: rows.length, limit: 100, skip: 0 }))
        })
      const ref =
        strategy === 'explicit-refetch'
          ? figbird.queryDesc(
              { serviceName: 'notes', method: 'find' },
              { realtime: 'refetch', allPages: true },
            )
          : figbird.query(figbird.q.notes.all().server())
      const visibleRows: unknown[] = []
      const unsub = ref.subscribe(state => {
        if (state.status === 'success') visibleRows.push(...state.data)
      })
      t.teardown(unsub)
      await flushTasks()
      pending.shift()!([])
      await flushTasks()

      // The first notification starts a fetch; the next races its complete response.
      notes.emit('created', { id: 1 })
      await flushTasks()
      notes.emit(event, { id: 1 })
      pending.shift()!([original])
      await flushTasks()
      // A projected row owns its fields, but a confirmed removal still
      // excludes its ID. Explicit refetch mode keeps the last whole response.
      const deleted = strategy === 'server-authoritative' && event === 'removed'
      t.deepEqual(ref.getSnapshot()!.data, deleted ? [] : [original])

      const finalRows = event === 'removed' ? [] : [original]
      t.is(pending.length, 1, `${strategy}: the race schedules a trailing reconciliation`)
      pending.shift()!(finalRows)
      await flushTasks()
      t.deepEqual(ref.getSnapshot()!.data, finalRows)
      for (const row of visibleRows) t.deepEqual(row, original)
      unsub()
    }
  }

  const serverOwned = { ...original, computed: 'server-only' }
  const { figbird: ownedFigbird, notes: ownedNotes } = createApp({ 1: original })
  const find = ownedNotes.find.bind(ownedNotes)
  ownedNotes.find = async params => {
    const result = await find(params)
    return { ...result, data: result.data.map(item => ({ ...item, computed: 'server-only' })) }
  }
  const authoritative = ownedFigbird.query(ownedFigbird.q.notes.where({ id: 1 }).server())
  const unsubscribeAuthoritative = authoritative.subscribe(() => {})
  await waitFor(() => authoritative.getSnapshot().status === 'success', 'server-owned find')
  t.deepEqual(authoritative.getSnapshot().data, [serverOwned])

  const sibling = ownedFigbird.queryDesc(
    { serviceName: 'notes', method: 'get', resourceId: 1 },
    { fetchPolicy: 'network-only' },
  )
  const unsubscribeSibling = sibling.subscribe(() => {})
  await waitFor(() => sibling.getSnapshot()?.status === 'success', 'sibling get')
  t.deepEqual(
    authoritative.getSnapshot().data,
    [serverOwned],
    'a sibling fetch must not replace values owned by a server-authoritative query',
  )

  const complete = ownedFigbird.queryDesc(
    { serviceName: 'notes', method: 'find' },
    { allPages: true, fetchPolicy: 'network-only' },
  )
  const unsubscribeComplete = complete.subscribe(() => {})
  await waitFor(() => complete.getSnapshot()?.status === 'success', 'complete-set preload')
  ownedNotes.data = {}
  const previousFindCount = ownedNotes.counts.find
  complete.refetch()
  await waitFor(
    () => ownedNotes.counts.find > previousFindCount && !complete.getSnapshot()?.isFetching,
    'complete-set removal',
  )
  t.deepEqual(
    authoritative.getSnapshot().data,
    [],
    'an exhaustive fetch may still remove a server-authoritative row',
  )
  unsubscribeComplete()
  unsubscribeSibling()
  unsubscribeAuthoritative()
  ownedFigbird.dispose()
})

test('realtime invalidations preserve canonical entities and reconcile ordinary queries', async t => {
  const original = { id: 1, content: 'original', rank: 1, updatedAt: 1 }
  const revised = { ...original, content: 'revised', updatedAt: 2 }

  for (const source of ['id-only', 'adapter-classified'] as const) {
    const { figbird, notes } = createApp(
      { 1: original },
      source === 'adapter-classified'
        ? {
            isInvalidationEvent: ({ item }) =>
              typeof item === 'object' && item !== null && 'refresh' in item,
          }
        : {},
    )
    const getRef = figbird.queryDesc({
      serviceName: 'notes',
      method: 'get',
      resourceId: 1,
    })
    const findRef = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
    const visibleItems: unknown[] = []
    const unsubGet = getRef.subscribe(state => {
      if (state.status === 'success') visibleItems.push(state.data)
    })
    const unsubFind = findRef.subscribe(state => {
      if (state.status === 'success') visibleItems.push(...state.data)
    })
    await waitFor(
      () =>
        getRef.getSnapshot()?.status === 'success' && findRef.getSnapshot()?.status === 'success',
      `${source} initial queries`,
    )

    notes.data = { 1: revised }
    notes.emit('patched', source === 'id-only' ? { id: 1 } : { id: 1, refresh: true })

    t.deepEqual(figbird.getState().get('notes')!.entities.get('1'), original)
    t.deepEqual(getRef.getSnapshot()!.data, original)
    t.deepEqual(findRef.getSnapshot()!.data, [original])

    await waitFor(
      () =>
        !getRef.getSnapshot()?.isFetching &&
        !findRef.getSnapshot()?.isFetching &&
        notes.counts.find >= 2,
      `${source} reconciliation`,
    )
    t.is(notes.counts.get, 1, 'the live find already refreshed the row')
    t.is(notes.counts.find, 2)
    t.deepEqual(getRef.getSnapshot()!.data, revised)
    t.deepEqual(findRef.getSnapshot()!.data, [revised])
    for (const item of visibleItems) {
      t.true(
        typeof item === 'object' && item !== null && 'content' in item,
        `${source} never publishes an incomplete entity`,
      )
    }

    unsubGet()
    unsubFind()
  }
})

test('ordinary fetches do not add rows to unrelated or materialized queries', async t => {
  for (const initialCache of ['empty', 'populated'] as const) {
    const template: Note = { id: 1, content: 'workflow', rank: 0 }
    let expectedTemplate = template
    const { figbird, notes } = createApp({ 1: template })
    const find = notes.find.bind(notes)
    notes.find = params => {
      const query = params?.query ?? {}
      return find({
        ...params,
        query: Object.prototype.hasOwnProperty.call(query, 'rank') ? query : { ...query, rank: 1 },
      })
    }

    const templates = figbird.queryDesc({
      serviceName: 'notes',
      method: 'find',
      params: { query: { content: 'workflow', rank: 0 } },
    })
    let unsubscribeTemplates: (() => void) | undefined
    if (initialCache === 'populated') {
      unsubscribeTemplates = templates.subscribe(() => {})
      await waitFor(() => templates.getSnapshot()?.status === 'success', 'template preload')
    }

    const materializedRoot = figbird.queryDesc(
      { serviceName: 'notes', method: 'find' },
      { allPages: true },
    )
    const unsubscribeRoot = materializedRoot.subscribe(() => {})
    await waitFor(() => materializedRoot.getSnapshot()?.status === 'success', 'materialized root')
    const materializedWorkflows = figbird.queryDesc({
      serviceName: 'notes',
      method: 'find',
      params: { query: { content: 'workflow', $sort: { id: 1 } } },
    })
    const unsubscribeMaterialized = materializedWorkflows.subscribe(() => {})
    await waitFor(
      () => materializedWorkflows.getSnapshot()?.status === 'success',
      'materialized workflows',
    )
    t.deepEqual(materializedWorkflows.getSnapshot()!.data, [])

    const companyWorkflows = figbird.queryDesc({
      serviceName: 'notes',
      method: 'find',
      params: { query: { content: 'workflow' } },
    })
    const unsubscribeCompany = companyWorkflows.subscribe(() => {})
    await waitFor(() => companyWorkflows.getSnapshot()?.status === 'success', 'company workflows')
    t.deepEqual(companyWorkflows.getSnapshot()!.data, [])

    if (initialCache === 'empty') {
      unsubscribeTemplates = templates.subscribe(() => {})
      await waitFor(() => templates.getSnapshot()?.status === 'success', 'template fetch')
    } else {
      expectedTemplate = { ...template, computed: 'updated' }
      notes.data = { 1: expectedTemplate }
      const previousFindCount = notes.counts.find
      templates.refetch()
      await waitFor(
        () => notes.counts.find > previousFindCount && !templates.getSnapshot()?.isFetching,
        'template refetch',
      )
    }

    const previousRootFetchCount = notes.counts.find
    materializedRoot.refetch()
    await waitFor(
      () =>
        notes.counts.find > previousRootFetchCount && !materializedRoot.getSnapshot()?.isFetching,
      'materialized root refetch',
    )

    t.deepEqual(
      companyWorkflows.getSnapshot()!.data,
      [],
      `${initialCache} cache must not turn fetch discovery into query membership`,
    )
    t.deepEqual(
      materializedWorkflows.getSnapshot()!.data,
      [],
      `${initialCache} cache must not bypass materialized-root membership`,
    )
    t.deepEqual(
      templates.getSnapshot()!.data,
      [expectedTemplate],
      `${initialCache} cache must retain sibling-owned rows across a root refetch`,
    )
    unsubscribeTemplates?.()
    unsubscribeCompany()
    unsubscribeMaterialized()
    unsubscribeRoot()
    figbird.dispose()
  }
})

test('an overrun fetch response is discarded and reconciled', async t => {
  const original = { id: 1, content: 'original', rank: 1, updatedAt: 1 }
  const { figbird, notes } = createApp({ 1: original }, { eventBatchInterval: 10 })
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  const unsub = ref.subscribe(() => {})
  await waitFor(() => ref.getSnapshot()?.status === 'success', 'the initial find')

  notes.setDelay(80)
  ref.refetch()
  await waitFor(() => notes.counts.find === 2, 'the delayed refetch to start')

  let latest = original
  for (let index = 0; index <= MAX_FETCH_JOURNAL_EVENTS; index++) {
    latest = {
      ...original,
      content: `patched ${index}`,
      updatedAt: index + 2,
    }
    notes.emit('patched', latest)
  }
  notes.data = { 1: latest }
  notes.setDelay(0)

  await waitFor(
    () =>
      notes.counts.find === 3 &&
      ref.getSnapshot()?.status === 'success' &&
      !ref.getSnapshot()?.isFetching,
    'the overflow reconciliation',
  )
  t.is((ref.getSnapshot()!.data as Note[])[0]!.content, latest.content)
  t.is(notes.counts.find, 3)
  unsub()
})

test('fetch rebase does not resurrect a row removed while the fetch was in flight', async t => {
  const original = { id: 1, content: 'original', rank: 1, updatedAt: 100 }
  const { figbird, notes } = createApp({ 1: original })
  t.teardown(() => figbird.dispose())

  // Slow initial find returns a snapshot with a newer updatedAt than the
  // pre-deletion payload emitted with the `removed` event.
  const firstFetch = deferred<{ total: number; limit: number; skip: number; data: Note[] }>()
  const secondFetch = deferred<{ total: number; limit: number; skip: number; data: Note[] }>()
  let findCalls = 0
  notes.find = (() => {
    findCalls++
    return findCalls === 1 ? firstFetch.promise : secondFetch.promise
  }) as never

  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  const unsub = ref.subscribe(() => {})
  t.teardown(unsub)

  await waitFor(() => findCalls === 1, 'slow find to start')
  // Realtime removal arrives carrying an older updatedAt than the in-flight response.
  notes.emit('removed', { id: 1, content: 'original', rank: 1, updatedAt: 50 })
  await flushTasks()

  firstFetch.resolve({
    total: 1,
    limit: 100,
    skip: 0,
    data: [{ id: 1, content: 'newer before delete', rank: 1, updatedAt: 200 }],
  })
  await waitFor(() => ref.getSnapshot()?.status === 'success', 'rebased find')

  t.deepEqual(
    ref.getSnapshot()!.data,
    [],
    'journaled removal must not be dropped by isItemStale against a slow fetch',
  )
  secondFetch.resolve({ total: 0, limit: 100, skip: 0, data: [] })
  await waitFor(() => !ref.getSnapshot()?.isFetching, 'trailing reconcile')
  t.deepEqual(ref.getSnapshot()!.data, [])
})

test('snapshot .all() does not materialize the service for live queries', async t => {
  const { figbird, notes } = createApp({
    1: { id: 1, content: 'alpha', rank: 1, updatedAt: 1 },
    2: { id: 2, content: 'beta', rank: 2, updatedAt: 1 },
  })
  t.teardown(() => figbird.dispose())

  const snap = figbird.query(figbird.q.notes.snapshot().all())
  const unsubSnap = snap.subscribe(() => {})
  t.teardown(unsubSnap)
  await waitFor(() => snap.getSnapshot().status === 'success', 'snapshot all')
  t.is(notes.counts.find, 1)

  // A subsequent live filtered query must hit the server, not read from the frozen snapshot.
  const live = figbird.query(figbird.q.notes.where({ content: 'alpha' }))
  const unsubLive = live.subscribe(() => {})
  t.teardown(unsubLive)
  await waitFor(() => live.getSnapshot().status === 'success', 'live query')
  t.is(notes.counts.find, 2)
})

test('synchronous refetch inside an error listener does not strand reconciliation pending', async t => {
  const { figbird, notes } = createApp(
    {
      1: { id: 1, content: 'alpha', rank: 1, updatedAt: 1 },
      2: { id: 2, content: 'beta', rank: 2, updatedAt: 1 },
    },
    { retry: false },
  )
  t.teardown(() => figbird.dispose())

  const realFind = notes.find.bind(notes)
  let failSecond = true
  let calls = 0
  notes.find = ((params: Parameters<typeof realFind>[0]) => {
    calls++
    if (calls === 2 && failSecond) {
      failSecond = false
      return Promise.reject(new Error('transient'))
    }
    return realFind(params)
  }) as never

  const root = figbird.queryDesc({ serviceName: 'notes', method: 'find' }, { allPages: true })
  let retried = false
  const unsub = root.subscribe(state => {
    if (state.error && !retried) {
      retried = true
      root.refetch()
    }
  })
  t.teardown(unsub)

  await waitFor(() => root.getSnapshot()?.status === 'success', 'initial materialize')
  t.is(calls, 1)

  // Refetch fails on attempt 2, listener synchronously calls root.refetch() -> attempt 3 succeeds.
  root.refetch()
  await waitFor(
    () =>
      calls === 3 && root.getSnapshot()?.status === 'success' && !root.getSnapshot()?.isFetching,
    'synchronous retry recovery',
  )
  t.true(retried, 'error listener must have triggered the synchronous refetch')

  const stored = figbird.getState().get('notes')!.queries.get(root.hash())
  t.false(stored?.pending, 'pending must be cleared after synchronous retry succeeds')
})

for (const realtime of ['merge', 'refetch', 'disabled'] as const) {
  test(`service refresh respects a ${realtime} get's row ownership`, async t => {
    const { figbird, notes } = createApp({ 1: { id: 1, content: 'old', rank: 1 } })
    t.teardown(() => figbird.dispose())
    const detail = figbird.queryDesc(
      { serviceName: 'notes', method: 'get', resourceId: 1 },
      { realtime },
    )
    t.teardown(detail.subscribe(() => {}))
    await waitFor(() => detail.getSnapshot()?.status === 'success', 'detail')
    const list = figbird.query(figbird.q.notes.limit(2))
    t.teardown(list.subscribe(() => {}))
    await waitFor(() => list.getSnapshot().status === 'success', 'page')
    const gets = notes.counts.get
    notes.data[1] = { id: 1, content: 'new', rank: 1 }
    figbird.refetch('notes')
    await flushTasks()
    t.deepEqual(detail.getSnapshot()?.data, notes.data[1])
    t.is(notes.counts.get - gets, realtime === 'merge' ? 0 : 1)
  })
}

for (const change of [{ rank: 4 }, { content: 'hidden' }]) {
  test(`the first .all() changes a visible row's ${Object.keys(change)[0]}`, async t => {
    const { figbird, notes } = createApp({
      1: { id: 1, content: 'shown', rank: 1 },
      2: { id: 2, content: 'shown', rank: 2 },
      3: { id: 3, content: 'shown', rank: 3 },
    })
    t.teardown(() => figbird.dispose())
    const page = figbird.query(figbird.q.notes.where({ content: 'shown' }).orderBy('rank').limit(2))
    t.teardown(page.subscribe(() => {}))
    await waitFor(() => page.getSnapshot().status === 'success', 'page')
    t.deepEqual(ids(page.getSnapshot().data), [1, 2])
    notes.data[1] = { ...notes.data[1]!, ...change }
    const all = figbird.query(figbird.q.notes.all())
    t.teardown(all.subscribe(() => {}))
    await waitFor(() => all.getSnapshot().status === 'success', 'all')
    await flushTasks()
    t.deepEqual(ids(page.getSnapshot().data), [2, 3])
  })
}

test('a failed lookup of a skipped row rechecks its detail without reporting deletion', async t => {
  const { figbird, notes } = createApp({
    1: { id: 1, content: 'one', rank: 1 },
    2: { id: 2, content: 'two', rank: 2 },
  })
  t.teardown(() => figbird.dispose())
  const detail = figbird.queryDesc({ serviceName: 'notes', method: 'get', resourceId: 1 })
  const errors: Error[] = []
  t.teardown(
    detail.subscribe(state => {
      if (state.error) errors.push(state.error)
    }),
  )
  await waitFor(() => detail.getSnapshot()?.status === 'success', 'detail')
  const list = figbird.query(figbird.q.notes.all())
  t.teardown(list.subscribe(() => {}))
  await waitFor(() => list.getSnapshot().status === 'success', 'all')
  const find = notes.find.bind(notes)
  notes.find = async params => {
    if ((params?.query as { id?: unknown })?.id) throw new Error('lookup unavailable')
    const page = await find(params)
    return { ...page, data: page.data.filter(item => item.id !== 1), total: 1 }
  }
  notes.data[1] = { id: 1, content: 'fresh', rank: 1 }
  list.refetch()
  await flushTasks()
  t.deepEqual(errors, [])
  t.deepEqual(detail.getSnapshot()?.data, notes.data[1])
  t.deepEqual(ids(list.getSnapshot().data), [2])
})

for (const order of [
  ['fetch', 'event', 'reject'],
  ['fetch', 'reject', 'event'],
  ['event', 'fetch', 'reject'],
  ['event', 'reject', 'fetch'],
  ['reject', 'event', 'fetch'],
  ['reject', 'fetch', 'event'],
] as const) {
  test(`a single visible row through ${order.join(' → ')}`, async t => {
    const original = { id: 1, content: 'original', rank: 1, updatedAt: 1 }
    const fetched = { ...original, rank: 2, updatedAt: 2 }
    const latest = { ...original, rank: 3, updatedAt: 3 }
    const { figbird, notes } = createApp({ 1: original }, { retry: false })
    t.teardown(() => figbird.dispose())
    const detail = figbird.query(figbird.q.notes.get(1))
    const frozen = figbird.query(figbird.q.notes.get(1).snapshot())
    for (const ref of [detail, frozen]) t.teardown(ref.subscribe(() => {}))
    await waitFor(
      () => [detail, frozen].every(ref => ref.getSnapshot().status === 'success'),
      'both gets',
    )

    const replica = replicaOf(figbird.getState().get('notes')!)
    const ack = deferred<Note>()
    notes.patch = () => ack.promise
    const write = t.throwsAsync(figbird.m.notes.patch(1, { content: 'draft' }), {
      message: 'rejected',
    })
    await flushTasks()
    notes.data[1] = fetched
    const release = deferred<void>()
    const find = notes.find.bind(notes)
    notes.find = async params => {
      const response = await find(params)
      await release.promise
      return response
    }
    const list = figbird.query(figbird.q.notes.where({ rank: { $in: [1, 2, 3] } }).all())
    t.teardown(list.subscribe(() => {}))
    await flushTasks()
    t.is(notes.counts.find, 1, 'held find')

    let pending = true
    let confirmed = original
    for (const action of order) {
      if (action === 'event') {
        notes.data[1] = confirmed = latest
        notes.emit('patched', latest)
      } else if (action === 'fetch') {
        release.resolve()
        await waitFor(() => list.getSnapshot().status === 'success', 'list response')
        if (confirmed !== latest) confirmed = fetched
      } else {
        pending = false
        ack.reject(new Error('rejected'))
        await write
      }
      await flushTasks()
      const visible = pending ? { ...confirmed, content: 'draft' } : confirmed
      t.deepEqual(replica.getSynced('1'), confirmed, action)
      t.is(replica.hasOverlay('1'), pending, action)
      t.deepEqual(detail.getSnapshot().data, visible, action)
      t.deepEqual(frozen.getSnapshot().data, original, action)
      if (list.getSnapshot().status === 'success')
        t.deepEqual(list.getSnapshot().data, [visible], action)
    }
  })
}

test('a sibling get settling during a server query cannot replace its computed result', async t => {
  const original = { id: 1, content: 'one', rank: 1 }
  const { figbird, notes } = createApp({ 1: original })
  t.teardown(() => figbird.dispose())
  const live = figbird.query(figbird.q.notes.get(1))
  t.teardown(live.subscribe(() => {}))
  await waitFor(() => live.getSnapshot().status === 'success', 'live detail')

  const response = deferred<Awaited<ReturnType<typeof notes.find>>>()
  notes.find = () => response.promise
  const server = figbird.query(figbird.q.notes.server())
  const shown: unknown[] = []
  t.teardown(
    server.subscribe(state => {
      if (state.status === 'success') shown.push(state.data)
    }),
  )
  await flushTasks()
  notes.data[1] = { ...original, rank: 2 }
  await live.refetch()
  await waitFor(() => live.getSnapshot().data?.rank === 2, 'new detail')
  const computed = { ...original, rank: 2, computed: 'server only' }
  response.resolve({ data: [computed], total: 1, limit: 100, skip: 0 })
  await waitFor(() => server.getSnapshot().status === 'success', 'server answer')
  for (const data of shown) t.deepEqual(data, [computed])
  t.deepEqual(server.getSnapshot().data, [computed])
})

for (const optimistic of [false, true]) {
  test(`a fetch during a pending patch cannot add a sibling list member (optimistic: ${optimistic})`, async t => {
    const { figbird, notes } = createApp({ 1: { id: 1, content: 'one', rank: 1 } })
    t.teardown(() => figbird.dispose())
    const list = figbird.query(figbird.q.notes.all())
    t.teardown(list.subscribe(() => {}))
    await waitFor(() => list.getSnapshot().status === 'success', 'list')
    const gate = deferred<Note>()
    notes.patch = () => gate.promise
    const row = { id: 2, content: 'two', rank: 2 }
    notes.data[2] = row
    const mutation = optimistic ? figbird.m.notes : figbird.m.notes.confirmed
    const write = mutation.patch(2, { content: 'draft' })
    const sources: string[] = []
    t.teardown(
      figbird.events.subscribe(event => {
        if (event.kind === 'cache:updated') sources.push(event.source)
      }),
    )
    const detail = figbird.query(figbird.q.notes.get(2))
    t.teardown(detail.subscribe(() => {}))
    await waitFor(() => detail.getSnapshot().status === 'success', 'sibling fetch')
    const during = ids(list.getSnapshot().data)
    const source = sources[0]
    const content = detail.getSnapshot().data?.content
    gate.resolve({ ...row, content: 'saved' })
    await write
    t.deepEqual(during, [1])
    t.is(source, 'fetch')
    t.is(content, optimistic ? 'draft' : 'two')
  })
}

test('a first discovery during a confirmed write does not replay as a create on a pending list', async t => {
  const { figbird, notes } = createApp({ 1: { id: 1, content: 'one', rank: 1 } })
  t.teardown(() => figbird.dispose())
  const ack = deferred<Note>()
  notes.patch = () => ack.promise
  const write = figbird.m.notes.confirmed.patch(1, { content: 'saving' })
  const held = deferred<void>()
  const find = notes.find.bind(notes)
  notes.find = async params => {
    const page = await find(params)
    await held.promise
    return page
  }
  const list = figbird.query(figbird.q.notes.where({ rank: 1 }).all())
  t.teardown(list.subscribe(() => {}))
  await waitFor(() => notes.counts.find === 1, 'held list')
  const detail = figbird.query(figbird.q.notes.get(1))
  t.teardown(detail.subscribe(() => {}))
  await waitFor(() => detail.getSnapshot().status === 'success', 'detail')
  held.resolve()
  await flushTasks()
  const count = notes.counts.find
  ack.resolve({ id: 1, content: 'saved', rank: 1 })
  await write
  t.is(count, 1)
})

test('a remote removal refills a full page immediately during a confirmed patch', async t => {
  const { figbird, notes } = createApp({
    1: { id: 1, content: 'one', rank: 1 },
    2: { id: 2, content: 'two', rank: 2 },
  })
  t.teardown(() => figbird.dispose())
  const page = figbird.query(figbird.q.notes.orderBy('rank').limit(1))
  t.teardown(page.subscribe(() => {}))
  await waitFor(() => page.getSnapshot().status === 'success', 'page')
  const ack = deferred<Note>()
  notes.patch = () => ack.promise
  const write = figbird.m.notes.confirmed.patch(1, { content: 'saving' })
  const held = deferred<void>()
  const find = notes.find.bind(notes)
  notes.find = async params => {
    const result = await find(params)
    await held.promise
    return result
  }
  const removed = notes.data[1]!
  delete notes.data[1]
  notes.emit('removed', removed)
  await flushTasks()
  const during = ids(page.getSnapshot().data)
  const requests = notes.counts.find
  held.resolve()
  await flushTasks()
  const after = ids(page.getSnapshot().data)
  ack.resolve({ id: 1, content: 'late', rank: 1 })
  await write
  t.deepEqual(during, [1])
  t.is(requests, 2)
  t.deepEqual(after, [2])
  t.deepEqual(ids(page.getSnapshot().data), [2])
})

test('a confirmed patch refreshes server queries before the next queued patch settles', async t => {
  const { figbird, notes } = createApp({ 1: { id: 1, content: 'one', rank: 1 } })
  t.teardown(() => figbird.dispose())
  const server = figbird.query(figbird.q.notes.server())
  t.teardown(server.subscribe(() => {}))
  await waitFor(() => server.getSnapshot().status === 'success', 'server list')
  const first = deferred<Note>()
  const second = deferred<Note>()
  let calls = 0
  notes.patch = () => (++calls === 1 ? first.promise : second.promise)
  const sources: string[] = []
  t.teardown(
    figbird.events.subscribe(event => {
      if (event.kind === 'cache:updated') sources.push(event.source)
    }),
  )
  const a = figbird.m.notes.confirmed.patch(1, { content: 'first' })
  const b = figbird.m.notes.confirmed.patch(1, { content: 'second' })
  const one = { id: 1, content: 'first', rank: 1 }
  notes.data[1] = one
  first.resolve(one)
  await a
  await flushTasks()
  const during = server.getSnapshot().data?.[0]?.content
  const two = { ...one, content: 'second' }
  notes.data[1] = two
  second.resolve(two)
  await b
  await flushTasks()
  t.is(during, 'first')
  t.is(server.getSnapshot().data?.[0]?.content, 'second')
  t.deepEqual(sources, ['mutation', 'mutation'])
})
