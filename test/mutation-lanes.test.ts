import test from 'ava'
import { TestClock } from './clock.js'
import type { QueryState } from '../lib'
import { createTestApp, waitFor } from './helpers'
import { deferred, schema, services, type MockItem, type Note } from './mutation-test-helpers'

test('mutation lanes: overlay-only fetch replay reconciles its server window after settlement', async t => {
  const initial = services()
  const seeded = {
    ...initial,
    notes: { data: { ...initial.notes.data, 3: { id: 3, content: 'third' } } },
  }
  const { figbird, feathers } = createTestApp(schema, seeded)
  const getRef = figbird.queryDesc({ serviceName: 'notes', method: 'get', resourceId: 1 })
  getRef.subscribe(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))

  const removeGate = deferred<MockItem>()
  const notes = feathers.service('notes')
  notes.remove = (() => removeGate.promise) as never
  const removing = figbird.m.notes.remove(1)

  const windowRef = figbird.queryDesc({
    serviceName: 'notes',
    method: 'find',
    params: { query: { $sort: { id: 1 }, $limit: 2 } },
  })
  let latest: QueryState<Note[], Record<string, unknown>> | undefined
  windowRef.subscribe(state => {
    latest = state as QueryState<Note[], Record<string, unknown>>
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  t.deepEqual(
    latest?.data?.map(note => note.id),
    [2],
  )
  const findCount = notes.counts.find

  delete notes.data[1]
  removeGate.resolve({ id: 1, content: 'hello' })
  await removing
  await new Promise(resolve => setTimeout(resolve, 10))

  t.is(notes.counts.find, findCount + 1)
  t.deepEqual(
    latest?.data?.map(note => note.id),
    [2, 3],
  )
})

test('mutation lanes: a batched realtime patch during a confirmed write refetches without a projection', async t => {
  const { figbird, feathers } = createTestApp(schema, services(), { eventBatchInterval: 20 })
  t.teardown(() => figbird.dispose())
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' }, { realtime: 'refetch' })
  let latest: QueryState<Note[], Record<string, unknown>> | undefined
  ref.subscribe(state => {
    latest = state as QueryState<Note[], Record<string, unknown>>
  })
  await waitFor(() => ref.getSnapshot()?.status === 'success', 'initial query')
  const initialFindCount = feathers.service('notes').counts.find

  const patchGate = deferred<MockItem>()
  const notes = feathers.service('notes')
  notes.patch = () => patchGate.promise
  const sources: string[] = []
  t.teardown(
    figbird.events.subscribe(event => {
      if (event.kind === 'cache:updated') sources.push(event.source)
    }),
  )
  const pending = figbird.m.notes.confirmed.patch(1, { content: 'mine' })
  notes.data[1] = { id: 1, content: 'other client' }
  notes.emit('patched', notes.data[1])
  patchGate.reject(new Error('mine failed'))
  await t.throwsAsync(() => pending, { message: 'mine failed' })
  await waitFor(() => ref.getSnapshot()?.data?.[0]?.content === 'other client', 'remote edit')

  t.deepEqual(sources, ['realtime'])
  t.is(feathers.service('notes').counts.find, initialFindCount + 1)
  t.is(latest?.data?.find(note => note.id === 1)?.content, 'other client')
})

test('mutation lanes: realtime that overtakes an acknowledgement keeps the newer state', async t => {
  const { figbird, feathers } = createTestApp(schema, {
    ...services(),
    notes: {
      data: {
        1: { id: 1, content: 'hello', updatedAt: 1 },
        2: { id: 2, content: 'world', updatedAt: 1 },
      },
    },
  })
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  let latest: QueryState<Note[], Record<string, unknown>> | undefined
  ref.subscribe(state => {
    latest = state as QueryState<Note[], Record<string, unknown>>
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  const notes = feathers.service('notes')

  const olderAck = deferred<MockItem>()
  notes.patch = (() => olderAck.promise) as never
  const patching = figbird.m.notes.patch(1, { content: 'mine' })
  notes.emit('patched', { id: 1, content: 'other client', updatedAt: 3 })
  await new Promise(resolve => setTimeout(resolve, 10))
  olderAck.resolve({ id: 1, content: 'mine', updatedAt: 2 })
  await patching
  await new Promise(resolve => setTimeout(resolve, 10))
  t.is(latest?.data?.find(note => note.id === 1)?.content, 'other client')

  const removedAfterPatch = deferred<MockItem>()
  notes.patch = (() => removedAfterPatch.promise) as never
  const patchingRemoved = figbird.m.notes.patch(2, { content: 'mine' })
  notes.emit('removed', { id: 2, content: 'world', updatedAt: 1 })
  await new Promise(resolve => setTimeout(resolve, 10))
  removedAfterPatch.resolve({ id: 2, content: 'mine', updatedAt: 2 })
  await patchingRemoved
  await new Promise(resolve => setTimeout(resolve, 10))
  t.deepEqual(
    latest?.data?.map(note => note.id),
    [1],
    'the acknowledgement does not resurrect a row removed after the patch',
  )
})

test('mutation lanes: an older realtime created does not overwrite a newer row', async t => {
  const { figbird, feathers } = createTestApp(schema, {
    ...services(),
    notes: { data: { 1: { id: 1, content: 'hello', updatedAt: 1 } } },
  })
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  let latest: QueryState<Note[], Record<string, unknown>> | undefined
  ref.subscribe(state => {
    latest = state as QueryState<Note[], Record<string, unknown>>
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  const notes = feathers.service('notes')

  notes.emit('patched', { id: 1, content: 'newer', updatedAt: 3 })
  notes.emit('created', { id: 1, content: 'older', updatedAt: 1 })
  await new Promise(resolve => setTimeout(resolve, 10))

  t.is(latest?.data?.find(note => note.id === 1)?.content, 'newer')
})

test('mutation lanes: an older realtime created still adds the newer cached row to queries', async t => {
  const { figbird, feathers } = createTestApp(schema, services())
  const notes = feathers.service('notes')
  const states: Record<string, QueryState<Note[], Record<string, unknown>> | undefined> = {}
  const finds = {
    plain: figbird.queryDesc({ serviceName: 'notes', method: 'find' }),
    window: figbird.queryDesc({
      serviceName: 'notes',
      method: 'find',
      params: { query: { $sort: { id: 1 }, $limit: 10 } },
    }),
  }
  for (const [name, ref] of Object.entries(finds)) {
    ref.subscribe(state => {
      states[name] = state as QueryState<Note[], Record<string, unknown>>
    })
  }
  await new Promise(resolve => setTimeout(resolve, 10))

  // The row reaches the cache newer than its created event, through a query that
  // doesn't add it to the finds.
  notes.data[5] = { id: 5, content: 'patched', updatedAt: 3 }
  figbird.queryDesc({ serviceName: 'notes', method: 'get', resourceId: 5 }).subscribe(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))
  notes.emit('created', { id: 5, content: 'created', updatedAt: 1 })
  await new Promise(resolve => setTimeout(resolve, 10))

  for (const name of Object.keys(finds)) {
    t.deepEqual(
      states[name]?.data?.map(note => `${note.id}:${note.content}`),
      ['1:hello', '2:world', '5:patched'],
      name,
    )
  }
})

test('mutation lanes: an older realtime created does not overwrite a newer row mid-write', async t => {
  const { figbird, feathers } = createTestApp(schema, {
    ...services(),
    notes: { data: { 1: { id: 1, content: 'hello', updatedAt: 1 } } },
  })
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  let latest: QueryState<Note[], Record<string, unknown>> | undefined
  ref.subscribe(state => {
    latest = state as QueryState<Note[], Record<string, unknown>>
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  const notes = feathers.service('notes')

  const ack = deferred<MockItem>()
  notes.patch = (() => ack.promise) as never
  const patching = figbird.m.notes.confirmed.patch(1, { content: 'mine' })
  notes.emit('patched', { id: 1, content: 'newer', updatedAt: 3 })
  notes.emit('created', { id: 1, content: 'older', updatedAt: 1 })
  await new Promise(resolve => setTimeout(resolve, 10))
  t.is(latest?.data?.find(note => note.id === 1)?.content, 'newer', 'while the write is in flight')

  ack.resolve({ id: 1, content: 'mine', updatedAt: 2 })
  await patching
  await new Promise(resolve => setTimeout(resolve, 10))
  t.is(latest?.data?.find(note => note.id === 1)?.content, 'newer', 'after the write settles')
})

for (const outcome of ['succeeds', 'fails'] as const) {
  test(`mutation lanes: an older created adds the newer row to finds when a pending write ${outcome}`, async t => {
    const { figbird, feathers } = createTestApp(schema, services())
    const find = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
    const findReady = deferred<void>()
    find.subscribe(state => {
      if (state.status === 'success') findReady.resolve()
    })
    await findReady.promise

    const notes = feathers.service('notes')
    notes.data[5] = { id: 5, content: 'newer', updatedAt: 3 }
    const getReady = deferred<void>()
    figbird.queryDesc({ serviceName: 'notes', method: 'get', resourceId: 5 }).subscribe(state => {
      if (state.status === 'success') getReady.resolve()
    })
    await getReady.promise
    t.false(find.getSnapshot()?.data?.some(note => note.id === 5))

    const ack = deferred<MockItem>()
    notes.patch = () => ack.promise
    const write = figbird.m.notes.confirmed.patch(5, { content: 'mine' })
    notes.emit('created', { id: 5, content: 'older', updatedAt: 1 })
    const duringWrite = find.getSnapshot()?.data?.find(note => note.id === 5)

    if (outcome === 'succeeds') {
      ack.resolve({ id: 5, content: 'mine', updatedAt: 2 })
      await write
    } else {
      ack.reject(new Error('patch failed'))
      await t.throwsAsync(() => write, { message: 'patch failed' })
    }

    t.deepEqual(duringWrite, { id: 5, content: 'newer', updatedAt: 3 })
    t.deepEqual(
      find.getSnapshot()?.data?.find(note => note.id === 5),
      duringWrite,
    )
  })
}

test('mutation lanes: an older create does not double-count a row outside the visible page', async t => {
  const { figbird, feathers } = createTestApp(schema, services(), { queryAwareFind: true })
  const notes = feathers.service('notes')
  notes.data[2] = { id: 2, content: 'newer', updatedAt: 3 }
  const page = figbird.queryDesc({
    serviceName: 'notes',
    method: 'find',
    params: { query: { $sort: { id: 1 }, $limit: 1 } },
  })
  page.subscribe(() => {})
  await waitFor(() => page.getSnapshot()?.status === 'success', 'initial page')
  t.deepEqual(
    page.getSnapshot()?.data?.map(note => note.id),
    [1],
  )
  t.is(page.getSnapshot()?.meta.total, 2)
  const findCount = notes.counts.find

  const offPage = figbird.queryDesc({ serviceName: 'notes', method: 'get', resourceId: 2 })
  offPage.subscribe(() => {})
  await waitFor(() => offPage.getSnapshot()?.status === 'success', 'off-page row')

  const ack = deferred<MockItem>()
  notes.patch = () => ack.promise
  const write = figbird.m.notes.confirmed.patch(2, { content: 'mine' })
  notes.emit('created', { id: 2, content: 'older', updatedAt: 1 })
  const totalDuringWrite = page.getSnapshot()?.meta.total
  ack.resolve({ id: 2, content: 'mine', updatedAt: 2 })
  await write

  t.is(totalDuringWrite, 2)
  t.is(page.getSnapshot()?.meta.total, 2)
  await waitFor(
    () => notes.counts.find > findCount && page.getSnapshot()?.isFetching === false,
    'page reconciliation',
  )
  t.deepEqual(
    page.getSnapshot()?.data?.map(note => note.id),
    [1],
  )
  t.is(page.getSnapshot()?.meta.total, 2)
  t.is(offPage.getSnapshot()?.data?.content, 'newer')
})

test('mutation lanes: the echo of our own remove does not swallow a re-create', async t => {
  const { figbird, feathers } = createTestApp(schema, services())
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  let latest: QueryState<Note[], Record<string, unknown>> | undefined
  ref.subscribe(state => {
    latest = state as QueryState<Note[], Record<string, unknown>>
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  const notes = feathers.service('notes')

  const createGate = deferred<MockItem>()
  notes.remove = (() => Promise.resolve({ id: 1, content: 'hello' })) as never
  notes.create = (() => createGate.promise) as never
  const removing = figbird.m.notes.remove(1)
  const recreating = figbird.m.notes.create({ id: 1, content: 'again' })
  await removing
  // Feathers acknowledges before it publishes: the remove's echo lands mid-create.
  notes.emit('removed', { id: 1, content: 'hello' })
  await new Promise(resolve => setTimeout(resolve, 10))
  // The server now holds the new row, for the refetch a re-create over our own remove asks for.
  notes.data = { ...notes.data, 1: { id: 1, content: 'again' } }
  createGate.resolve({ id: 1, content: 'again' })
  await recreating
  await new Promise(resolve => setTimeout(resolve, 10))

  t.is(latest?.data?.find(note => note.id === 1)?.content, 'again')
})

test('mutation lanes: a re-create after a mid-flight removal outranks the older acknowledgement', async t => {
  const { figbird, feathers } = createTestApp(schema, services())
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  let latest: QueryState<Note[], Record<string, unknown>> | undefined
  ref.subscribe(state => {
    latest = state as QueryState<Note[], Record<string, unknown>>
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  const notes = feathers.service('notes')

  // No updatedAt anywhere, so staleness can't decide; event order must.
  const ack = deferred<MockItem>()
  notes.patch = (() => ack.promise) as never
  const patching = figbird.m.notes.patch(2, { content: 'mine' })
  notes.emit('removed', { id: 2, content: 'world' })
  notes.data[2] = { id: 2, content: 'recreated elsewhere' }
  notes.emit('created', notes.data[2])
  await new Promise(resolve => setTimeout(resolve, 10))
  ack.resolve({ id: 2, content: 'mine' })
  await patching
  await new Promise(resolve => setTimeout(resolve, 10))

  t.is(latest?.data?.find(note => note.id === 2)?.content, 'recreated elsewhere')
})

test('mutation lanes: batch create acknowledgements advance lanes opened by later patches', async t => {
  const { figbird, feathers } = createTestApp(schema, services())
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  let latest: QueryState<Note[], Record<string, unknown>> | undefined
  ref.subscribe(state => {
    latest = state as QueryState<Note[], Record<string, unknown>>
  })
  await new Promise(resolve => setTimeout(resolve, 10))

  const createGate = deferred<MockItem[]>()
  const patchGate = deferred<MockItem>()
  feathers.service('notes').create = (() => createGate.promise) as never
  feathers.service('notes').patch = (() => patchGate.promise) as never

  const created = figbird.mutateDesc({
    serviceName: 'notes',
    method: 'create',
    data: [{ id: 10, content: 'optimistic create' }],
    optimistic: true,
  })
  const patched = figbird.m.notes.patch(10, { content: 'optimistic patch' })
  createGate.resolve([{ id: 10, content: 'server create' }])
  await created
  patchGate.reject(new Error('patch failed'))
  await t.throwsAsync(() => patched, { message: 'patch failed' })

  t.is(latest?.data?.find(note => note.id === 10)?.content, 'server create')
})

test('mutation lanes: route-string ids and numeric server ids share one lane and cache key', async t => {
  const { figbird, feathers } = createTestApp(schema, services())
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  let latest: QueryState<Note[], Record<string, unknown>> | undefined
  ref.subscribe(state => {
    latest = state as QueryState<Note[], Record<string, unknown>>
  })
  await new Promise(resolve => setTimeout(resolve, 10))

  const patchGate = deferred<MockItem>()
  const notes = feathers.service('notes')
  notes.patch = (() => patchGate.promise) as never
  const pending = figbird.m.notes.patch('1', { content: 'optimistic' })
  notes.data[1] = { id: 1, content: 'numeric server event' }
  notes.emit('patched', notes.data[1])
  patchGate.reject(new Error('patch failed'))
  await t.throwsAsync(() => pending, { message: 'patch failed' })

  t.is(latest?.data?.find(note => note.id === 1)?.content, 'numeric server event')
  t.is(latest?.data?.filter(note => String(note.id) === '1').length, 1)
  t.is(figbird.getState().get('notes')?.entities.size, 2)
})

test('mutation lanes: removing an uncached row still invalidates refetch queries', async t => {
  const { figbird, feathers } = createTestApp(schema, services())
  const ref = figbird.queryDesc(
    {
      serviceName: 'notes',
      method: 'find',
      params: { query: { $limit: 1 } },
    },
    { realtime: 'refetch' },
  )
  ref.subscribe(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))
  const notes = feathers.service('notes')
  const initialFindCount = notes.counts.find
  notes.remove = (() => {
    const removed = notes.data[2]!
    delete notes.data[2]
    return Promise.resolve(removed)
  }) as never

  await figbird.m.notes.confirmed.remove(2)
  await new Promise(resolve => setTimeout(resolve, 0))
  t.is(notes.counts.find, initialFindCount + 1)
})

test('mutations: null-id bulk removes apply every returned row', async t => {
  const { figbird, feathers } = createTestApp(schema, services())
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  let latest: QueryState<Note[], Record<string, unknown>> | undefined
  ref.subscribe(state => {
    latest = state as QueryState<Note[], Record<string, unknown>>
  })
  await new Promise(resolve => setTimeout(resolve, 10))

  const notes = feathers.service('notes')
  notes.remove = (() => {
    const removed = Object.values(notes.data)
    notes.data = {}
    return Promise.resolve(removed)
  }) as never
  await figbird.queryStore.mutate({
    serviceName: 'notes',
    method: 'remove',
    id: null as never,
    params: { query: { done: true } },
    optimistic: false,
  })

  t.deepEqual(latest?.data, [])
})

test('mutation lanes: explicit optimistic create items serialize dependent patches', async t => {
  const { figbird, feathers } = createTestApp(schema, services())
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  let latest: QueryState<Note[], Record<string, unknown>> | undefined
  ref.subscribe(state => {
    latest = state as QueryState<Note[], Record<string, unknown>>
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  const createGate = deferred<MockItem>()
  const patchGate = deferred<MockItem>()
  const calls: string[] = []
  feathers.service('notes').create = (() => {
    calls.push('create')
    return createGate.promise
  }) as never
  feathers.service('notes').patch = (() => {
    calls.push('patch')
    return patchGate.promise
  }) as never

  const created = figbird.m.notes.create(
    { id: 10, content: 'wire create' },
    { optimisticItem: { id: 10, content: 'optimistic create', parentId: 1 } },
  )
  const patched = figbird.m.notes.patch(10, { content: 'dependent patch' })
  t.deepEqual(calls, ['create'])
  t.like(
    latest?.data?.find(note => note.id === 10),
    { content: 'dependent patch', parentId: 1 },
    'the patch projects over the explicit optimistic item, not the wire payload',
  )

  createGate.resolve({ id: 10, content: 'server create' })
  await created
  t.deepEqual(calls, ['create', 'patch'])
  patchGate.resolve({ id: 10, content: 'dependent patch' })
  await patched
})

test('mutation lanes: raw confirmed creates with client ids serialize dependent patches', async t => {
  const { figbird, feathers } = createTestApp(schema, services())
  const createGate = deferred<MockItem>()
  const patchGate = deferred<MockItem>()
  const calls: string[] = []
  feathers.service('notes').create = (() => {
    calls.push('create')
    return createGate.promise
  }) as never
  feathers.service('notes').patch = (() => {
    calls.push('patch')
    return patchGate.promise
  }) as never

  const created = figbird.mutateDesc({
    serviceName: 'notes',
    method: 'create',
    data: { id: 10, content: 'wire create' },
  })
  const patched = figbird.m.notes.patch(10, { content: 'dependent patch' })
  t.deepEqual(calls, ['create'])

  createGate.resolve({ id: 10, content: 'server create' })
  await created
  t.deepEqual(calls, ['create', 'patch'])
  patchGate.resolve({ id: 10, content: 'dependent patch' })
  await patched
})

// A realtime event still waiting in the batch window when a write starts was received
// before the write, so the write's lane has to start from it.

async function batchedNotesApp() {
  const { figbird, feathers, adapter } = createTestApp(schema, services(), {
    eventBatchInterval: 50,
  })
  const ref = figbird.queryDesc({ serviceName: 'notes', method: 'find' })
  const view: { latest?: QueryState<Note[], Record<string, unknown>> } = {}
  ref.subscribe(state => {
    view.latest = state as QueryState<Note[], Record<string, unknown>>
  })
  await new Promise(resolve => setTimeout(resolve, 80))
  const notes = feathers.service('notes')
  const note = (id: number) => view.latest?.data?.find(item => item.id === id)
  return { figbird, adapter, notes, note }
}

test('mutation lanes: a failed optimistic patch keeps a realtime patch that was still batched', async t => {
  const { figbird, notes, note } = await batchedNotesApp()
  const gate = deferred<MockItem>()
  notes.patch = (() => gate.promise) as never

  notes.data[1] = { id: 1, content: 'remote edit' }
  notes.emit('patched', notes.data[1])
  const mine = figbird.m.notes.patch(1, { parentId: 7 })
  t.like(
    note(1),
    { content: 'remote edit', parentId: 7 },
    'the optimistic patch projects over the remote edit while in flight',
  )

  gate.reject(new Error('mine failed'))
  await t.throwsAsync(() => mine, { message: 'mine failed' })
  await new Promise(resolve => setTimeout(resolve, 120))
  t.deepEqual(note(1), { id: 1, content: 'remote edit' })
})

test('mutation lanes: a failed optimistic patch does not resurrect a row whose removal was still batched', async t => {
  const { figbird, notes, note } = await batchedNotesApp()
  const gate = deferred<MockItem>()
  notes.patch = (() => gate.promise) as never

  const removed = notes.data[1]
  delete notes.data[1]
  notes.emit('removed', removed)
  const mine = figbird.m.notes.patch(1, { parentId: 7 })
  t.is(note(1), undefined, 'the removed row is not shown while the patch is in flight')

  gate.reject(new Error('mine failed'))
  await t.throwsAsync(() => mine, { message: 'mine failed' })
  await new Promise(resolve => setTimeout(resolve, 120))
  t.is(note(1), undefined)
})

test('mutation lanes: an acknowledged optimistic patch lands over a realtime patch that was still batched', async t => {
  const { figbird, notes, note } = await batchedNotesApp()
  const gate = deferred<MockItem>()
  notes.patch = (() => gate.promise) as never

  notes.data[1] = { id: 1, content: 'remote edit' }
  notes.emit('patched', notes.data[1])
  const mine = figbird.m.notes.patch(1, { parentId: 7 })
  t.like(note(1), { content: 'remote edit', parentId: 7 })

  gate.resolve({ id: 1, content: 'remote edit', parentId: 7, updatedAt: 2 })
  await mine
  await new Promise(resolve => setTimeout(resolve, 120))
  t.deepEqual(note(1), { id: 1, content: 'remote edit', parentId: 7, updatedAt: 2 })
})

test('mutation lanes: a failed optimistic transaction keeps realtime events that were still batched', async t => {
  const { figbird, adapter, notes, note } = await batchedNotesApp()
  const gate = deferred<readonly unknown[]>()
  adapter.transaction = () => gate.promise

  notes.data[1] = { id: 1, content: 'remote edit' }
  notes.emit('patched', notes.data[1])
  const removed = notes.data[2]
  delete notes.data[2]
  notes.emit('removed', removed)
  const mine = figbird.transaction(tx => {
    tx.m.notes.patch(1, { parentId: 7 })
    tx.m.notes.patch(2, { parentId: 7 })
  })
  t.like(note(1), { content: 'remote edit', parentId: 7 })
  t.is(note(2), undefined)

  gate.reject(new Error('transaction failed'))
  await t.throwsAsync(() => mine, { message: 'transaction failed' })
  await new Promise(resolve => setTimeout(resolve, 120))
  t.deepEqual(note(1), { id: 1, content: 'remote edit' })
  t.is(note(2), undefined)
})

test('mutation lanes: optimistic remove of a row on a full page asks the server once', async t => {
  const rows: Record<number, MockItem> = {}
  for (let id = 1; id <= 15; id++) {
    rows[id] = { id, content: `note ${id}` }
  }
  const { figbird, feathers } = createTestApp(
    schema,
    { notes: { data: rows } },
    { queryAwareFind: true },
  )
  const notes = feathers.service('notes')
  t.teardown(() => figbird.dispose())

  // Load a full 5-row sorted server window (rows 1..5, total 15) and cache off-page row 12.
  const winRef = figbird.queryDesc({
    serviceName: 'notes',
    method: 'find',
    params: { query: { $sort: { id: 1 }, $limit: 5 } },
  })
  const offPageRef = figbird.queryDesc({
    serviceName: 'notes',
    method: 'get',
    resourceId: 12,
  })
  const unsubWin = winRef.subscribe(() => {})
  const unsubOff = offPageRef.subscribe(() => {})
  t.teardown(() => {
    unsubWin()
    unsubOff()
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  t.is(winRef.getSnapshot()?.meta.total, 15)

  // Optimistic remove of visible row 1 on the full window must trigger exactly one reconciliation.
  const findsBefore = notes.counts.find
  const removeVisible = deferred<MockItem>()
  notes.remove = (() => removeVisible.promise) as never
  const visiblePromise = figbird.m.notes.remove(1)
  delete notes.data[1]
  removeVisible.resolve({ id: 1, content: 'note 1' })
  await visiblePromise
  await new Promise(resolve => setTimeout(resolve, 20))
  t.is(
    notes.counts.find - findsBefore,
    1,
    'acknowledging an optimistic remove must reconcile a full server window once, not twice',
  )
})

for (const optimistic of [false, true])
  for (const age of ['missing', 'equal', 'older', 'newer'] as const)
    for (const echo of ['absent', 'first', 'last'])
      test(`a late delete respects recreation (echo=${echo}, ${age}, optimistic=${optimistic})`, async t => {
        const clock = new TestClock()
        const initial = services()
        const old = { id: 1, content: 'old', ...(age === 'missing' ? {} : { updatedAt: 2 }) }
        initial.notes.data[1] = old
        const { figbird, feathers } = createTestApp(schema, initial, { clock })
        const notes = feathers.service('notes')
        const list = figbird.query(figbird.q.notes.all())
        const detail = figbird.query(figbird.q.notes.get(1))
        list.subscribe(() => {})
        detail.subscribe(() => {})
        await clock.advance(500)
        const gate = deferred<MockItem>()
        notes.remove = () => gate.promise
        const remove = (optimistic ? figbird.m.notes : figbird.m.notes.confirmed).remove(1)
        await clock.advance(500)
        const replacement = {
          id: 1,
          content: 'new',
          ...(age === 'missing'
            ? {}
            : { updatedAt: age === 'equal' ? 2 : age === 'older' ? 1 : 3 }),
        }
        notes.data[1] = replacement
        if (echo === 'first') notes.emit('removed', old)
        notes.emit('created', replacement)
        if (echo === 'last') notes.emit('removed', old)
        await clock.advance(500)
        gate.resolve(old)
        await remove
        await clock.advance(5000)
        t.is(list.getSnapshot().data?.find(note => note.id === 1)?.content, 'new')
        t.is(detail.getSnapshot().data?.content, 'new')
        figbird.dispose()
      })

for (const echo of ['none', 'duplicate', 'stale'] as const)
  test(`edits queued behind a remove never reach the replacement (${echo})`, async t => {
    const clock = new TestClock()
    const { figbird, feathers } = createTestApp(schema, services(), { clock })
    const notes = feathers.service('notes')
    const detail = figbird.query(figbird.q.notes.get(1))
    detail.subscribe(() => {})
    await clock.advance(500)
    const gate = deferred<MockItem>()
    notes.remove = () => gate.promise
    const remove = figbird.m.notes.confirmed.remove(1)
    await clock.advance(500)
    const cancelled = t.throwsAsync(figbird.m.notes.confirmed.patch(1, { content: 'before' }))
    const replacement = { id: 1, content: 'new', updatedAt: 2 }
    notes.data[1] = replacement
    notes.emit('created', replacement)
    await clock.advance(500)
    t.is(detail.getSnapshot().data?.content, 'new')
    const after = t.throwsAsync(figbird.m.notes.confirmed.patch(1, { content: 'after' }))
    if (echo === 'duplicate') notes.emit('created', replacement)
    if (echo === 'stale') notes.emit('created', { id: 1, content: 'echo', updatedAt: 1 })
    gate.resolve({ id: 1, content: 'hello' })
    await Promise.all([remove, cancelled, after])
    await clock.advance(5000)
    t.is(notes.counts.patch, 0)
    t.is(detail.getSnapshot().data?.content, 'new')
    await figbird.m.notes.confirmed.patch(1, { content: 'later' })
    t.is(detail.getSnapshot().data?.content, 'later')
    figbird.dispose()
  })

for (const first of ['old echo', 'stale echo', 'other creation', 'removed replacement'] as const)
  test(`queued edits cannot cross a later creation after a ${first}`, async t => {
    const clock = new TestClock()
    const initial = services()
    const old = { id: 1, content: 'old', updatedAt: 2 }
    initial.notes.data[1] = old
    const { figbird, feathers } = createTestApp(schema, initial, { clock })
    const notes = feathers.service('notes')
    const detail = figbird.query(figbird.q.notes.get(1))
    detail.subscribe(() => {})
    await clock.advance(500)
    const gate = deferred<MockItem>()
    notes.remove = () => gate.promise
    const remove = figbird.m.notes.confirmed.remove(1)
    await clock.advance(500)
    const earlier =
      first === 'old echo'
        ? old
        : first === 'stale echo'
          ? { ...old, updatedAt: 1 }
          : { ...old, content: 'middle', updatedAt: 3 }
    notes.emit('created', earlier)
    await clock.advance(500)
    const cancelled = t.throwsAsync(
      figbird.m.notes.confirmed.patch(1, { content: 'wrong lifetime' }),
    )
    if (first === 'removed replacement') notes.emit('removed', earlier)
    const final = { ...old, content: 'final', updatedAt: 4 }
    notes.data[1] = final
    notes.emit('created', final)
    await clock.advance(500)
    const edit = t.throwsAsync(figbird.m.notes.confirmed.patch(1, { content: 'too early' }))
    gate.resolve(old)
    await Promise.all([remove, cancelled, edit])
    await clock.advance(5000)
    t.is(notes.counts.patch, 0)
    t.is(detail.getSnapshot().data?.content, 'final')
    figbird.dispose()
  })
