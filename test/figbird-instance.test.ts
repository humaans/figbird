import { RENDER_READ_LEASE_MS } from '../lib/core/renderReadLease'
import { flushTasks, TestClock } from './clock.js'
import test from 'ava'
import { FeathersAdapter } from '../lib/adapters/feathers'
import { Figbird } from '../lib/core/figbird'
import { MAX_RETAINED_UNREFERENCED_ENTITIES } from '../lib/core/queryStore'
import { createSchema, service } from '../lib/core/schema'
import { systemClock, type Clock } from '../lib/core/clock'
import { sameValue } from '../lib/core/valueEquality'
import type { FindResult } from '../lib/testing'
import { mockFeathers } from './helpers'

/** A burst larger than the event log a fetch used to keep. */
const MAX_FETCH_JOURNAL_EVENTS = 1024

interface Note {
  id: number
  content: string
  tag?: string
  updatedAt?: number
}

interface Post {
  id: number
  title: string
  body: string
  updatedAt?: number
}

const schema = createSchema({
  services: {
    notes: service<{ item: Note }>(),
    posts: service<{ item: Post }>(),
  },
})

test('Figbird instance retains idle queries and releases owned resources on disposal', async t => {
  const clock = new TestClock()
  const feathers = mockFeathers({
    notes: {
      data: {
        1: { id: 1, content: 'hello' },
      },
    },
    posts: {
      data: {
        1: { id: 1, title: 'post title', body: 'post body' },
      },
    },
  })
  const adapter = new FeathersAdapter(feathers)
  let realtimeSubscriptions = 0
  let visibilitySubscriptions = 0
  let connectionSubscriptions = 0
  const subscribe = adapter.subscribe.bind(adapter)
  adapter.subscribe = (name, handlers) => {
    realtimeSubscriptions++
    const unsubscribe = subscribe(name, handlers)
    return () => {
      realtimeSubscriptions--
      unsubscribe()
    }
  }
  adapter.subscribeToConnectionEvents = () => {
    connectionSubscriptions++
    return () => {
      connectionSubscriptions--
    }
  }
  const figbird = new Figbird({
    schema,
    adapter,
    gcTime: 10,
    clock,
    visibility: {
      isHidden: () => false,
      onChange: () => {
        visibilitySubscriptions++
        return () => {
          visibilitySubscriptions--
        }
      },
    },
  })
  const ref = figbird.query(figbird.q.notes)
  const unsubscribe = ref.subscribe(() => {})
  await ref.suspensePromise()
  const idleQueue = figbird.createMutationQueue({ schedule: () => ({ wait: 10_000 }) })
  const idleWrite = idleQueue.m.notes.patch(1, { content: 'saved after expiry' })
  unsubscribe()
  t.true(figbird.inspect().length > 0, 'idle cache survives immediate unmount')
  await clock.advance(9)
  t.true(figbird.inspect().length > 0, 'retained until the exact deadline')
  await clock.advance(1)
  t.is(figbird.inspect().length, 0, 'idle queries expire')
  t.is(figbird.getState().get('notes')?.entities.size, 1, 'pending mutation retains its row')
  t.is(realtimeSubscriptions, 1)
  idleQueue.flush()
  await idleWrite
  t.is(figbird.getState().size, 0, 'unreferenced entities and services expire')
  t.is(realtimeSubscriptions, 0)

  await figbird.m.notes.patch(1, { content: 'written without a query' })
  t.is(figbird.getState().size, 0, 'settled writes release services recreated after expiry')
  await figbird.m.notes.create([{ id: 2, content: 'created without a query' }])
  t.is(figbird.getState().size, 0, 'unkeyed writes release unreferenced entities too')

  const releaseDependency = figbird.queryStore.ensureRealtimeSubscription('posts')
  const releaseSecondDependency = figbird.queryStore.ensureRealtimeSubscription('posts')
  t.false(figbird.getState().has('posts'), 'dependency subscriptions need no cached rows')
  t.is(realtimeSubscriptions, 1)
  releaseDependency()
  releaseDependency()
  t.is(realtimeSubscriptions, 1, 'another dependency owner keeps the subscription alive')
  releaseSecondDependency()
  t.is(realtimeSubscriptions, 0, 'the last dependency owner releases the subscription')

  const all = figbird.query(figbird.q.notes.all())
  const releaseAll = all.subscribe(() => {})
  await all.suspensePromise()
  releaseAll()
  await clock.advance(10)
  t.false(figbird.getState().has('notes'), 'idle complete materializations expire too')
  t.is(realtimeSubscriptions, 0, 'expired materializations release realtime ownership')

  const prepared = figbird.prepare(figbird.q.notes.all())
  await prepared.promise
  await clock.advance(10)
  t.true(figbird.getState().has('notes'), 'an explicit preparation keeps the service available')
  prepared.release()
  await clock.advance(10)
  t.false(figbird.getState().has('notes'), 'releasing the preparation starts normal retention')

  const pinned = figbird.query(figbird.q.notes.where({ tag: 'active' }))
  const releasePinned = pinned.subscribe(() => {})
  await pinned.suspensePromise()
  const preparation = figbird.prepare(figbird.q.notes.where({ tag: 'prepared' }))
  await preparation.promise
  const find = feathers.service('notes').find.bind(feathers.service('notes'))
  let resolvePending!: () => void
  const gate = new Promise<void>(resolve => {
    resolvePending = resolve
  })
  feathers.service('notes').find = async params => {
    if (params?.query?.tag === 'pending') await gate
    return find(params)
  }
  const pendingRef = figbird.query(figbird.q.notes.where({ tag: 'pending' }))
  const pendingRead = pendingRef.suspensePromise()
  const oldestBuilder = figbird.q.notes.where({ tag: 'abandoned-0' })
  const oldest = figbird.query(oldestBuilder)
  await oldest.suspensePromise()
  t.is(figbird.query(oldestBuilder), oldest, 'a recent retry reuses the settled reference')
  for (let index = 1; index < 100; index++) {
    await figbird.query(figbird.q.notes.where({ tag: `abandoned-${index}` })).suspensePromise()
  }
  await clock.advance(RENDER_READ_LEASE_MS + 10)
  t.true(figbird.inspect().length <= 20, 'abandoned roots release their underlying subscriptions')
  t.is(figbird.query(figbird.q.notes.where({ tag: 'active' })), pinned)
  t.is(figbird.query(figbird.q.notes.where({ tag: 'pending' })), pendingRef)
  t.true(figbird.inspectRelational().some(row => row.prepareCount === 1))
  const retry = figbird.query(oldestBuilder)
  t.not(retry, oldest, 'older abandoned reads can be recreated under pressure')
  await retry.suspensePromise()
  resolvePending()
  await pendingRead
  t.is(pendingRef.getSnapshot().status, 'success')
  releasePinned()
  preparation.release()

  const queue = figbird.createMutationQueue({ schedule: () => ({ wait: 10_000 }) })
  const pending = queue.m.notes.patch(1, { content: 'saved during disposal' })
  const second = queue.m.notes.patch(1, { content: 'second write' })
  figbird.dispose()
  figbird.dispose()
  await Promise.all([pending, second])
  t.is(feathers.service('notes').data[1]?.content, 'second write')
  t.is(figbird.getState().size, 0, 'late writes cannot resurrect the disposed cache')
  t.is(realtimeSubscriptions, 0)
  t.is(visibilitySubscriptions, 0)
  t.is(connectionSubscriptions, 0)
  t.throws(() => figbird.query(figbird.q.notes), { message: /disposed/ })
  t.throws(() => figbird.m.notes.patch(1, { content: 'too late' }), { message: /disposed/ })
  t.throws(() => new Figbird({ adapter, schema, gcTime: -1 }), { message: /gcTime/ })
})

test('queryDesc reads each service independently with a schema', async t => {
  const note = { id: 1, content: 'hello' }
  const post = { id: 1, title: 'post title', body: 'post body' }
  const feathers = mockFeathers({
    notes: { data: { 1: note } },
    posts: { data: { 1: post } },
  })
  const figbird = new Figbird({ schema, adapter: new FeathersAdapter(feathers) })
  t.teardown(() => figbird.dispose())

  const noteGet = figbird.queryDesc({ serviceName: 'notes', method: 'get', resourceId: 1 })
  const noteFind = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  const postGet = figbird.queryDesc({ serviceName: 'posts', method: 'get', resourceId: 1 })
  const postFind = figbird.queryDesc({ serviceName: 'posts', method: 'find' })
  for (const query of [noteGet, noteFind, postGet, postFind]) {
    t.teardown(query.subscribe(() => {}))
  }
  await flushTasks()

  t.deepEqual(noteGet.getSnapshot()?.data, note)
  t.deepEqual(noteFind.getSnapshot()?.data, [note])
  t.deepEqual(postGet.getSnapshot()?.data, post)
  t.deepEqual(postFind.getSnapshot()?.data, [post])
})

test('queryDesc supports get and find without a schema', async t => {
  const note = { id: 1, content: 'hello' }
  const feathers = mockFeathers({ notes: { data: { 1: note } } })
  const figbird = new Figbird({ adapter: new FeathersAdapter(feathers) })
  t.teardown(() => figbird.dispose())

  const get = figbird.queryDesc({ serviceName: 'notes', method: 'get', resourceId: 1 })
  const find = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  t.teardown(get.subscribe(() => {}))
  t.teardown(find.subscribe(() => {}))
  await flushTasks()

  t.deepEqual(get.getSnapshot()?.data, note)
  t.deepEqual(find.getSnapshot()?.data, [note])
})

test('figbird.mutate with create', async t => {
  const feathers = mockFeathers({
    notes: {
      data: {
        1: { id: 1, content: 'hello' },
      },
    },
  })
  const adapter = new FeathersAdapter(feathers)
  const figbird = new Figbird({ adapter })

  await figbird.mutateDesc({
    serviceName: 'notes',
    method: 'create',
    data: { id: 2, content: 'world' },
  })

  const query = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  const result = await new Promise(resolve => {
    query.subscribe(state => {
      if (state.status === 'success') {
        resolve(state.data)
      }
    })
  })

  t.like(result, [
    { id: 1, content: 'hello' },
    { id: 2, content: 'world' },
  ])
})

test('figbird.mutate with update', async t => {
  const feathers = mockFeathers({
    notes: {
      data: {
        1: { id: 1, content: 'hello' },
      },
    },
  })
  const adapter = new FeathersAdapter(feathers)
  const figbird = new Figbird({ adapter })

  await figbird.mutateDesc({
    serviceName: 'notes',
    method: 'update',
    id: 1,
    data: { id: 1, content: 'world' },
  })

  const query = figbird.queryDesc({ serviceName: 'notes', method: 'get', resourceId: 1 })
  const result = await new Promise(resolve => {
    query.subscribe(state => {
      if (state.status === 'success') {
        resolve(state.data)
      }
    })
  })

  t.like(result, { id: 1, content: 'world' })
})

test('figbird.mutate with patch', async t => {
  const feathers = mockFeathers({
    notes: {
      data: {
        1: { id: 1, content: 'hello' },
      },
    },
  })
  const adapter = new FeathersAdapter(feathers)
  const figbird = new Figbird({ adapter })

  await figbird.mutateDesc({
    serviceName: 'notes',
    method: 'patch',
    id: 1,
    data: { content: 'world' },
  })

  const query = figbird.queryDesc({ serviceName: 'notes', method: 'get', resourceId: 1 })
  const result = await new Promise(resolve => {
    query.subscribe(state => {
      if (state.status === 'success') {
        resolve(state.data)
      }
    })
  })

  t.like(result, { id: 1, content: 'world' })
})

test('figbird.mutate with remove', async t => {
  const feathers = mockFeathers({
    notes: {
      data: {
        1: { id: 1, content: 'hello' },
      },
    },
  })
  const adapter = new FeathersAdapter(feathers)
  const figbird = new Figbird({ adapter })

  await figbird.mutateDesc({ serviceName: 'notes', method: 'remove', id: 1 })

  const query = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  const result = await new Promise(resolve => {
    query.subscribe(state => {
      if (state.status === 'success') {
        resolve(state.data)
      }
    })
  })

  t.deepEqual(result, [])
})

test('figbird.refetch coalesces an in-flight query into one follow-up fetch', async t => {
  const feathers = mockFeathers({ notes: { data: {} } })
  const notes = feathers.service('notes')
  const pending: Array<(result: FindResult) => void> = []
  let findCalls = 0
  notes.find = () => {
    findCalls++
    return new Promise<FindResult>(resolve => pending.push(resolve))
  }

  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    reconnectJitter: 0,
  })
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  const unsub = ref.subscribe(() => {})
  t.is(findCalls, 1)

  figbird.refetch('notes')
  t.is(findCalls, 1, 'no duplicate fetch starts in the current generation')

  pending.shift()!({
    data: [{ id: 1, content: 'stale' }],
    total: 1,
    limit: 100,
    skip: 0,
  })
  await new Promise(resolve => setTimeout(resolve, 0))
  t.is(findCalls, 2, 'one dirty follow-up starts after the first fetch settles')

  pending.shift()!({
    data: [{ id: 1, content: 'latest' }],
    total: 1,
    limit: 100,
    skip: 0,
  })
  await new Promise(resolve => setTimeout(resolve, 0))

  t.deepEqual(ref.getSnapshot()?.data, [{ id: 1, content: 'latest' }])
  unsub()
})

test('figbird.query keeps $sort precedence in query identity', t => {
  const figbird = new Figbird({ schema, adapter: new FeathersAdapter(mockFeathers({})) })

  const byTagThenContent = figbird.query(figbird.q.notes.orderBy('tag').orderBy('content'))
  const byContentThenTag = figbird.query(figbird.q.notes.orderBy('content').orderBy('tag'))

  t.not(byTagThenContent, byContentThenTag)
  t.is(byTagThenContent, figbird.query(figbird.q.notes.orderBy('tag').orderBy('content')))
  t.is(
    figbird.query(figbird.q.notes.where({ tag: 'a', content: 'b' }).orderBy('tag')),
    figbird.query(figbird.q.notes.where({ content: 'b', tag: 'a' }).orderBy('tag')),
    'filter key order still does not affect identity',
  )
})

test('realtime events for rows no query references leave the entity cache bounded', async t => {
  const feathers = mockFeathers({
    notes: { data: { 1: { id: 1, content: 'kept', tag: 'narrow' } } },
    posts: { data: { 1: { id: 1, title: 'first', body: 'kept' } } },
  })
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    eventBatchInterval: 0,
  })
  const narrow = figbird.query(figbird.q.notes.where({ tag: 'narrow' }))
  const releaseNarrow = narrow.subscribe(() => {})
  const all = figbird.query(figbird.q.posts.all())
  const releaseAll = all.subscribe(() => {})
  await Promise.all([narrow.suspensePromise(), all.suspensePromise()])

  const events = MAX_RETAINED_UNREFERENCED_ENTITIES * 2
  for (let id = 2; id <= events + 1; id++) {
    feathers.service('notes').emit('created', { id, content: 'unrelated', tag: 'other' })
  }
  // Each create re-sorts the materialized root, so the posts stay few.
  const posts = 100
  for (let id = 2; id <= posts + 1; id++) {
    feathers.service('posts').emit('created', { id, title: 'new', body: 'kept' })
  }

  const notes = figbird.getState().get('notes')!.entities
  t.is(notes.size, 1 + MAX_RETAINED_UNREFERENCED_ENTITIES, 'unreferenced rows are bounded')
  t.true(notes.has('1'), 'the referenced row stays')
  t.true(notes.has(String(events + 1)), 'the most recently touched rows stay')
  t.is(figbird.getState().get('posts')!.entities.size, posts + 1, 'materialized keeps every row')
  releaseNarrow()
  releaseAll()
})

test('a fetch that never settles does not suspend the entity cache bound', async t => {
  const feathers = mockFeathers({
    notes: { data: { 1: { id: 1, content: 'kept', tag: 'narrow' } } },
  })
  const notes = feathers.service('notes')
  const find = notes.find.bind(notes)
  notes.find = params =>
    params?.query?.tag === 'hung' ? new Promise<FindResult>(() => {}) : find(params)
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    eventBatchInterval: 0,
  })
  const narrow = figbird.query(figbird.q.notes.where({ tag: 'narrow' }))
  const releaseNarrow = narrow.subscribe(() => {})
  await narrow.suspensePromise()
  const releaseHung = figbird.query(figbird.q.notes.where({ tag: 'hung' })).subscribe(() => {})

  const events = MAX_RETAINED_UNREFERENCED_ENTITIES * 3
  for (let id = 2; id <= events + 1; id++) {
    notes.emit('created', { id, content: 'unrelated', tag: 'other' })
  }

  // Only rows journaled for the pending fetch to rebase over outlast the bound.
  const entities = figbird.getState().get('notes')!.entities
  t.true(
    entities.size <= 1 + Math.max(MAX_RETAINED_UNREFERENCED_ENTITIES, MAX_FETCH_JOURNAL_EVENTS),
  )
  t.true(entities.has('1'), 'the referenced row stays')
  releaseHung()
  releaseNarrow()
})

test('inspection reuses frozen compiled classification reasons', t => {
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(
      mockFeathers({ notes: { data: { 1: { id: 1, content: 'hello' } } } }),
    ),
  })
  t.teardown(() => figbird.dispose())
  const ref = figbird.queryDesc(
    { serviceName: 'notes', method: 'find', params: { query: { $limit: 1 } } },
    { realtime: 'merge' },
  )
  const unsubscribe = ref.subscribe(() => {})
  t.teardown(unsubscribe)

  const reasons = figbird.inspect()[0]?.classificationReasons
  t.deepEqual(reasons, [{ code: 'window-filter', detail: '$limit' }])
  t.is(figbird.inspect()[0]?.classificationReasons, reasons)
  t.true(Object.isFrozen(reasons))
  for (const reason of reasons ?? []) t.true(Object.isFrozen(reason))
})

test('a proven continuous reconnect preserves data and telemetry without a fetch', async t => {
  const feathers = mockFeathers({ notes: { data: { 1: { id: 1, content: 'hello' } } } })
  const adapter = new FeathersAdapter(feathers)
  let connection: Parameters<NonNullable<typeof adapter.subscribeToConnectionEvents>>[0] = () => {}
  adapter.subscribeToConnectionEvents = handler => {
    connection = handler
    return () => {}
  }
  let missed = false
  const figbird = new Figbird({
    adapter,
    schema,
    reconnectJitter: 0,
    continuity: { missedEventsOnReconnect: () => missed, onMissedEvents: () => () => {} },
  })
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  const unsubscribe = ref.subscribe(() => {})
  t.teardown(unsubscribe)
  t.teardown(() => figbird.dispose())
  await new Promise(resolve => setTimeout(resolve, 0))
  const observed: string[] = []
  t.teardown(figbird.events.subscribe(event => observed.push(event.kind)))
  const before = ref.getSnapshot()
  const notes = feathers.service('notes')
  let reads = 0
  const find = notes.find.bind(notes)
  notes.find = (...args) => {
    reads += 1
    return find(...args)
  }
  connection({ type: 'reconnected' })
  await new Promise(resolve => setTimeout(resolve, 0))
  t.is(reads, 0)
  t.true(observed.includes('connection:reconnected'))
  t.false(observed.includes('reconnect:sweep'))
  t.is(ref.getSnapshot(), before)
  missed = true
  connection({ type: 'reconnected' })
  await new Promise(resolve => setTimeout(resolve, 0))
  t.is(reads, 1)
  t.is(observed.filter(kind => kind === 'reconnect:sweep').length, 1)
})

test('FeathersAdapter connectionEvents can decorate or replace default connection subscriptions', async t => {
  const socketListeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const emitSocket = (event: string, ...args: unknown[]) => {
    for (const listener of socketListeners.get(event) ?? []) listener(...args)
  }
  const feathers = mockFeathers({ notes: { data: { 1: { id: 1, content: 'hello' } } } })
  feathers.io = {
    active: true,
    on(event: string, listener: (...args: unknown[]) => void) {
      const set = socketListeners.get(event) ?? new Set()
      set.add(listener)
      socketListeners.set(event, set)
    },
    off(event: string, listener: (...args: unknown[]) => void) {
      socketListeners.get(event)?.delete(listener)
    },
  }

  let readyListeners = 0
  let triggerReady = () => {}
  const adapter = new FeathersAdapter(feathers, {
    connectionEvents: (handler, defaultSubscribe) => {
      let pendingReconnect = false
      const unsubDefault = defaultSubscribe(event => {
        if (event.type === 'disconnected') {
          pendingReconnect = false
          handler(event)
          return
        }
        if (event.type === 'reconnected') {
          pendingReconnect = true
          return
        }
        if (event.type !== 'connected') {
          handler(event)
        }
      })
      readyListeners += 1
      triggerReady = () => {
        if (pendingReconnect) {
          pendingReconnect = false
          handler({ type: 'reconnected' })
        } else {
          handler({ type: 'connected' })
        }
      }
      return () => {
        readyListeners -= 1
        unsubDefault()
      }
    },
  })

  const figbird = new Figbird({
    adapter,
    schema,
    reconnectJitter: 0,
    reconcileCooldown: 0,
  })
  t.teardown(() => figbird.dispose())
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  const unsub = ref.subscribe(() => {})
  t.teardown(unsub)
  await flushTasks()

  const notes = feathers.service('notes')
  let reads = 0
  const find = notes.find.bind(notes)
  notes.find = (...args) => {
    reads += 1
    return find(...args)
  }

  // Raw socket disconnect + reconnect does not sweep until custom notification-ready fires.
  emitSocket('disconnect', 'transport close')
  emitSocket('connect')
  await flushTasks()
  t.is(reads, 0)

  triggerReady()
  await flushTasks()
  t.is(reads, 1)

  t.is(readyListeners, 1)
  figbird.dispose()
  t.is(readyListeners, 0)
  t.is(socketListeners.get('connect')?.size ?? 0, 0)
  t.is(socketListeners.get('disconnect')?.size ?? 0, 0)

  // Events fired after dispose/unsubscribe are ignored.
  triggerReady()
  await flushTasks()
  t.is(reads, 1)

  // Complete replacement works without calling defaultSubscribe, and unsubscribe is idempotent.
  let replacementUnsubCount = 0
  let emitLate = () => {}
  const received: string[] = []
  const replaced = new FeathersAdapter(feathers, {
    connectionEvents: handler => {
      handler({ type: 'connected' })
      emitLate = () => handler({ type: 'reconnected' })
      return () => {
        replacementUnsubCount += 1
      }
    },
  })
  const stopReplaced = replaced.subscribeToConnectionEvents(event => received.push(event.type))
  t.deepEqual(received, ['connected'])
  t.is(socketListeners.get('connect')?.size ?? 0, 0)
  stopReplaced()
  stopReplaced()
  emitLate()
  t.is(replacementUnsubCount, 1)
  t.deepEqual(received, ['connected'])

  // If connectionEvents throws during setup after calling defaultSubscribe, default listeners clean up.
  const failing = new FeathersAdapter(feathers, {
    connectionEvents: (_handler, defaultSubscribe) => {
      defaultSubscribe(() => {})
      throw new Error('setup failed')
    },
  })
  t.throws(() => failing.subscribeToConnectionEvents(() => {}), { message: 'setup failed' })
  t.is(socketListeners.get('connect')?.size ?? 0, 0)
  t.is(socketListeners.get('disconnect')?.size ?? 0, 0)

  // If custom connectionEvents unsubscribe throws during dispose(), realtime subscriptions
  // and the rest of the store still clean up without leaking.
  let realtimeUnsubscribed = false
  const throwingFeathers = mockFeathers({ notes: { data: { 1: { id: 1, content: 'hi' } } } })
  const notesService = throwingFeathers.service('notes')
  const origOff = notesService.off.bind(notesService)
  notesService.off = (event, listener) => {
    realtimeUnsubscribed = true
    return origOff(event, listener)
  }
  const throwingAdapter = new FeathersAdapter(throwingFeathers, {
    connectionEvents: () => () => {
      throw new Error('teardown boom')
    },
  })
  const throwingFigbird = new Figbird({ adapter: throwingAdapter, schema })
  const unsubThrowing = throwingFigbird.query(throwingFigbird.q.notes).subscribe(() => {})
  t.teardown(unsubThrowing)
  await flushTasks()
  t.throws(() => throwingFigbird.dispose(), { message: 'teardown boom' })
  t.true(realtimeUnsubscribed)
})

test.serial(
  'figbird.prepare marks rejected promises handled while still rejecting when awaited',
  async t => {
    const boom = new Error('prepare failed')
    const feathers = mockFeathers({ notes: { data: {} } })
    feathers.service('notes').find = () => Promise.reject(boom)
    const figbird = new Figbird({
      schema,
      adapter: new FeathersAdapter(feathers),
      retry: false,
    })
    t.teardown(() => figbird.dispose())

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    t.teardown(() => process.off('unhandledRejection', onUnhandled))

    // Retaining the prepare handle without awaiting `prepared.promise` must not
    // trigger an unhandledRejection event.
    const prepared = figbird.prepare(figbird.q.notes)
    t.teardown(prepared.release)
    await new Promise(resolve => setTimeout(resolve, 20))
    t.deepEqual(unhandled, [])

    // Callers that do await `prepared.promise` still observe the original error.
    const err = await t.throwsAsync(() => prepared.promise)
    t.is(err, boom)

    // Disposing while an unawaited prepare is still in flight also avoids unhandledRejection.
    const pendingFeathers = mockFeathers({ notes: { data: {} } })
    pendingFeathers.service('notes').find = () => new Promise(() => {})
    const pendingFigbird = new Figbird({
      schema,
      adapter: new FeathersAdapter(pendingFeathers),
      retry: false,
    })
    pendingFigbird.prepare(pendingFigbird.q.notes)
    pendingFigbird.dispose()
    await new Promise(resolve => setTimeout(resolve, 20))
    t.deepEqual(unhandled, [])
  },
)

test('sameValue handles shared references and asymmetric cyclic objects', t => {
  // Shared reference in a DAG must equal a distinct JSON copy.
  const shared = { a: 1, nested: [2, 3] }
  const dag = { first: shared, second: shared }
  const jsonCopy = JSON.parse(JSON.stringify(dag)) as unknown
  t.true(sameValue(dag, jsonCopy))
  t.true(sameValue(jsonCopy, dag))

  const cycle1: Record<string, unknown> = { v: 1 }
  cycle1.self = cycle1

  const cycle1Copy: Record<string, unknown> = { v: 1 }
  cycle1Copy.self = cycle1Copy

  const bisimilarInner: Record<string, unknown> = { v: 1 }
  const bisimilarCycle2: Record<string, unknown> = { v: 1, self: bisimilarInner }
  bisimilarInner.self = bisimilarCycle2

  const unequalInner: Record<string, unknown> = { v: 2 }
  const unequalCycle2: Record<string, unknown> = { v: 1, self: unequalInner }
  unequalInner.self = unequalCycle2

  t.true(sameValue(cycle1, cycle1Copy))
  t.true(sameValue(cycle1, bisimilarCycle2))
  t.false(sameValue(cycle1, unequalCycle2))
})

test('cancelled in-flight prepare cleans up immediately without trapping cold failure', async t => {
  let rejectFirst!: (error: Error) => void
  let calls = 0
  const feathers = mockFeathers({ notes: { data: { 1: { id: 1, content: 'ok' } } } })
  const origFind = feathers.service('notes').find.bind(feathers.service('notes'))
  feathers.service('notes').find = ((params?: unknown) => {
    calls++
    if (calls === 1) {
      return new Promise((_resolve, reject) => {
        rejectFirst = reject
      })
    }
    return origFind(params as never)
  }) as never

  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    retry: false,
  })
  t.teardown(() => figbird.dispose())

  const prepared = figbird.prepare(figbird.q.notes)
  const firstRef = figbird.query(figbird.q.notes)
  let resolvedEarly = false
  void prepared.promise.then(() => {
    resolvedEarly = true
  })
  // Cancel while still in flight — no React component ever rendered this query.
  prepared.release()
  await new Promise(resolve => setTimeout(resolve, 10))
  t.false(resolvedEarly, 'release() must not falsely resolve prepared.promise as data ready')

  // Late rejection must not leave a trapped error ref for later mounts.
  rejectFirst(new Error('cancelled route failed'))
  await new Promise(resolve => setTimeout(resolve, 10))

  const nextRef = figbird.query(figbird.q.notes)
  t.not(nextRef, firstRef)
  const unsub = nextRef.subscribe(() => {})
  t.teardown(unsub)
  await nextRef.suspensePromise()
  t.is(nextRef.getSnapshot().status, 'success')
  t.is(nextRef.getSnapshot().data?.length, 1)
})

test('disposing Figbird mid-flight rejects in-flight prepare() promises', async t => {
  const feathers = mockFeathers({ notes: { data: {} } })
  feathers.service('notes').find = () => new Promise(() => {})
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    retry: false,
  })

  const prepared = figbird.prepare(figbird.q.notes)
  figbird.dispose()
  await t.throwsAsync(prepared.promise, { message: 'figbird: instance has been disposed' })
})

test('QueryConnectionCoordinator guards post-dispose callbacks and isolates throwing unsubscribes', async t => {
  const feathers = mockFeathers({ notes: { data: { 1: { id: 1, content: 'hello' } } } })
  const clock = new TestClock()
  let fireVisibility = () => {}
  let fireMissed = () => {}
  let hidden = true
  let connectionCleaned = false

  const adapter = new FeathersAdapter(feathers, {
    connectionEvents: () => () => {
      connectionCleaned = true
    },
  })
  const figbird = new Figbird({
    schema,
    adapter,
    clock,
    reconnectJitter: [50, 50],
    visibility: {
      isHidden: () => hidden,
      onChange: listener => {
        fireVisibility = listener
        return () => {
          throw new Error('visibility unsub failed')
        }
      },
    },
    continuity: {
      missedEventsOnReconnect: () => false,
      onMissedEvents: listener => {
        fireMissed = listener
        return () => {
          throw new Error('continuity unsub failed')
        }
      },
    },
  })

  const ref = figbird.query(figbird.q.notes)
  ref.subscribe(() => {})
  await flushTasks()
  const findsBeforeDispose = feathers.service('notes').counts.find

  t.throws(() => figbird.dispose(), { message: 'visibility unsub failed' })
  t.true(connectionCleaned, 'connection unsubscribe still ran despite visibility throw')

  // Firing visibility/continuity callbacks post-dispose must not throw or schedule fetches.
  hidden = false
  t.notThrows(() => fireVisibility())
  t.notThrows(() => fireMissed())
  await clock.advance(200)
  t.is(feathers.service('notes').counts.find, findsBeforeDispose)
})

test('FeathersAdapter reports initial Socket.IO v4 connect_error even when socket.active is true', async t => {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const managerListeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const makeEmitter = (map: Map<string, Set<(...args: unknown[]) => void>>) => ({
    on(event: string, fn: (...args: unknown[]) => void) {
      const set = map.get(event) ?? new Set()
      set.add(fn)
      map.set(event, set)
    },
    off(event: string, fn: (...args: unknown[]) => void) {
      map.get(event)?.delete(fn)
    },
    emit(event: string, ...args: unknown[]) {
      for (const fn of map.get(event) ?? []) fn(...args)
    },
  })
  const manager = makeEmitter(managerListeners)
  const socket = {
    ...makeEmitter(listeners),
    // Socket.IO v4 sets active === true on initial connection attempts with auto-reconnect.
    active: true,
    io: manager,
  }
  const feathers = Object.assign(mockFeathers({ notes: { data: {} } }), { io: socket })
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
  })
  t.teardown(() => figbird.dispose())

  const observed: Array<{ kind: string; phase?: string; error?: string }> = []
  figbird.events.subscribe(event => {
    if (event.kind === 'connection:error') {
      observed.push({ kind: event.kind, phase: event.phase, error: event.error.message })
    } else if (event.kind === 'connection:reconnect-failed') {
      observed.push({
        kind: event.kind,
        ...(event.error ? { error: event.error.message } : {}),
      })
    }
  })

  socket.emit('connect_error', new Error('initial handshake failed'))
  socket.emit('disconnect', 'transport close')
  socket.emit('connect_error', new Error('reconnect attempt failed'))
  manager.emit('reconnect_failed')
  await flushTasks()

  t.deepEqual(observed, [
    { kind: 'connection:error', phase: 'connect', error: 'initial handshake failed' },
    { kind: 'connection:reconnect-failed', error: 'reconnect attempt failed' },
  ])
})

test('timers gating an awaited result keep a Node process alive', async t => {
  const RETRY_DELAY = 3
  const BATCH_INTERVAL = 7
  const unreferenced = new Set<number>()
  const clock: Clock = {
    now: systemClock.now,
    setTimeout(callback, delay) {
      const timer = systemClock.setTimeout(callback, delay)
      return {
        cancel: timer.cancel,
        unref() {
          unreferenced.add(delay)
          timer.unref()
        },
      }
    },
  }
  const feathers = mockFeathers({ notes: { data: { 1: { id: 1, content: 'hello' } } } })
  const notes = feathers.service('notes')
  const find = notes.find.bind(notes)
  let failures = 1
  notes.find = params => {
    if (failures-- > 0)
      return Promise.reject(Object.assign(new Error('unavailable'), { code: 503 }))
    return find(params)
  }
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    clock,
    retry: 1,
    retryDelay: RETRY_DELAY,
    eventBatchInterval: BATCH_INTERVAL,
  })
  t.teardown(() => figbird.dispose())

  const ref = figbird.query(figbird.q.notes.all())
  const merged = new Promise<void>(resolve => {
    t.teardown(
      ref.subscribe(state => {
        if (state.data?.length === 2) resolve()
      }),
    )
  })
  await ref.suspensePromise()
  notes.emit('created', { id: 2, content: 'realtime' })
  await merged

  t.false(unreferenced.has(RETRY_DELAY), 'the retry backoff timer stays referenced')
  t.false(unreferenced.has(BATCH_INTERVAL), 'the realtime batch timer stays referenced')
})

test('QueryConnectionCoordinator unwinds visibility and continuity listeners if setup throws', t => {
  const feathers = mockFeathers({ notes: { data: {} } })
  let visibilityUnsubbed = false
  let continuityUnsubbed = false

  const adapter = new FeathersAdapter(feathers, {
    connectionEvents: () => {
      throw new Error('connection setup failed')
    },
  })

  t.throws(
    () =>
      new Figbird({
        schema,
        adapter,
        visibility: {
          isHidden: () => false,
          onChange: () => () => {
            visibilityUnsubbed = true
          },
        },
        continuity: {
          missedEventsOnReconnect: () => false,
          onMissedEvents: () => () => {
            continuityUnsubbed = true
          },
        },
      }),
    { message: 'connection setup failed' },
  )
  t.true(visibilityUnsubbed, 'visibility listener must unwind on constructor failure')
  t.true(continuityUnsubbed, 'continuity listener must unwind on constructor failure')
})

test('QueryStore.dispose() finishes cleanup across all services when one realtime unsubscribe throws', async t => {
  const twoSchema = createSchema({
    services: {
      a: service<{ item: Note }>(),
      b: service<{ item: Note }>(),
    },
  })
  const feathers = mockFeathers({
    a: { data: { 1: { id: 1, content: 'a1' } } },
    b: { data: { 1: { id: 1, content: 'b1' } } },
  })
  const adapter = new FeathersAdapter(feathers)
  let unsubbedB = false
  const origSubscribe = adapter.subscribe.bind(adapter)
  adapter.subscribe = (serviceName, handlers) => {
    const unsub = origSubscribe(serviceName, handlers)
    return () => {
      if (serviceName === 'a') throw new Error('a off failed')
      unsubbedB = true
      unsub()
    }
  }
  const figbird = new Figbird({ schema: twoSchema, adapter })
  const refA = figbird.query(figbird.q.a)
  const refB = figbird.query(figbird.q.b)
  refA.subscribe(() => {})
  refB.subscribe(() => {})
  await flushTasks()

  t.throws(() => figbird.dispose(), { message: 'a off failed' })
  t.true(unsubbedB, 'second service realtime unsubscribe must still run')
  t.is(figbird.getState().size, 0, 'store state must still be cleared after throwing unsubscribe')
})
