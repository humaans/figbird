import test from 'ava'
import { FeathersAdapter } from '../lib/adapters/feathers'
import { Figbird } from '../lib/core/figbird'
import { createSchema, service } from '../lib/core/schema'
import { compareValues, type ValueComparator } from '../lib/core/sort'
import { mockFeathers } from './helpers'
import { flushTasks } from './clock'
import { deferred } from './mutation-test-helpers'

/**
 * Window maintenance: server-window finds merge realtime events locally when the
 * event's effect on the window is provable, and fall back to a refetch for the
 * rest. See maintainWindow in lib/core/windowDecision.ts for the
 * soundness argument these tests exercise branch by branch.
 */

// A type alias (not an interface) so the implicit index signature satisfies the
// mock client's TestItem.
type Note = {
  id: number
  text: string
  rank: number | null
  tag: string
  updatedAt: number
}

const schema = createSchema({
  services: {
    notes: service<{ item: Note }>(),
  },
})

const seed = (): Record<number, Note> => ({
  1: { id: 1, text: 'a', rank: 1, tag: 'x', updatedAt: 1 },
  2: { id: 2, text: 'b', rank: 2, tag: 'x', updatedAt: 1 },
  3: { id: 3, text: 'c', rank: 3, tag: 'x', updatedAt: 1 },
  4: { id: 4, text: 'd', rank: 4, tag: 'x', updatedAt: 1 },
})

function createApp({
  defaultSort,
  compare,
  defaultLimit,
}: {
  defaultSort?: Record<string, 1 | -1>
  compare?: ValueComparator
  /** The server's page size for finds without a `$limit` (`paginate.default`). */
  defaultLimit?: number
} = {}) {
  const feathers = mockFeathers(
    { notes: { data: seed() } },
    {
      queryAwareFind: true,
      ...(compare ? { compare } : {}),
      ...(defaultLimit === undefined ? {} : { defaultLimit }),
    },
  )
  const adapter = new FeathersAdapter(feathers)
  const figbird = new Figbird({
    schema,
    adapter,
    eventBatchInterval: 0,
    reconcileCooldown: 0,
    ...(defaultSort ? { defaultSort } : {}),
    ...(compare ? { compare } : {}),
  })
  const notes = feathers.service('notes')
  return { figbird, notes }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 10))

/** Subscribe to a find on notes and await the initial fetch. */
async function watch(
  figbird: ReturnType<typeof createApp>['figbird'],
  query: Record<string, unknown>,
) {
  const ref = figbird.queryDesc(
    { serviceName: 'notes', method: 'find', params: { query } },
    { realtime: 'merge' },
  )
  const unsub = ref.subscribe(() => {})
  await settle()
  const snapshot = () => {
    const state = ref.getSnapshot()
    if (state?.status !== 'success') throw new Error(`expected success, got ${state?.status}`)
    return state
  }
  return {
    unsub,
    refetch: () => ref.refetch(),
    texts: () => (snapshot().data as Note[]).map(note => note.text),
    total: () => (snapshot().meta as { total: number }).total,
  }
}

// Server-side mutation emulation: update the mock's row set (so refetches see the
// change) and emit the corresponding realtime event.
function serverCreate(notes: ReturnType<typeof createApp>['notes'], item: Note) {
  notes.data[item.id] = item
  notes.emit('created', item)
}

function serverPatch(notes: ReturnType<typeof createApp>['notes'], item: Note) {
  notes.data[item.id] = item
  notes.emit('patched', item)
}

function serverRemove(notes: ReturnType<typeof createApp>['notes'], id: number) {
  const item = notes.data[id]
  delete notes.data[id]
  notes.emit('removed', item)
}

test('in-place patch of a visible row merges without a refetch', async t => {
  const { figbird, notes } = createApp()
  const { texts, total, unsub } = await watch(figbird, { $sort: { rank: 1 }, $limit: 3 })
  t.deepEqual(texts(), ['a', 'b', 'c'])
  const finds = notes.counts.find

  serverPatch(notes, { id: 2, text: 'b2', rank: 2, tag: 'x', updatedAt: 2 })
  await settle()

  t.is(notes.counts.find, finds)
  t.deepEqual(texts(), ['a', 'b2', 'c'])
  t.is(total(), 4)
  unsub()
})

test('patch moving a visible row past a full window refetches', async t => {
  for (const limit of [1, 3]) {
    const { figbird, notes } = createApp()
    const { texts, unsub } = await watch(figbird, { $sort: { rank: 1 }, $limit: limit })
    const finds = notes.counts.find

    serverPatch(notes, { id: 1, text: 'a2', rank: 99, tag: 'x', updatedAt: 2 })
    await settle()

    t.is(notes.counts.find, finds + 1)
    t.deepEqual(texts(), ['b', 'c', 'd'].slice(0, limit))
    unsub()
  }
})

test('underfilled window: creates insert at their sorted position', async t => {
  const { figbird, notes } = createApp()
  const { texts, total, unsub } = await watch(figbird, { $sort: { rank: 1 }, $limit: 10 })
  const finds = notes.counts.find

  serverCreate(notes, { id: 5, text: 'n', rank: 2.5, tag: 'x', updatedAt: 1 })
  await settle()

  t.is(notes.counts.find, finds)
  t.deepEqual(texts(), ['a', 'b', 'n', 'c', 'd'])
  t.is(total(), 5)
  unsub()
})

test('query reapply rebuilds membership directly and keeps meta totals exact', async t => {
  const { figbird } = createApp()
  const ref = figbird.queryDesc(
    { serviceName: 'notes', method: 'find', params: { query: { tag: 'x' } } },
    { realtime: 'merge' },
  )
  const unsub = ref.subscribe(() => {})
  await settle()
  const queryId = ref.details().queryId
  const serviceState = figbird.getState().get('notes')!
  serviceState.entities.set('5', {
    id: 5,
    text: 'new',
    rank: 5,
    tag: 'x',
    updatedAt: 1,
  })

  figbird.queryStore.reapplyQuery(queryId, new Set())
  let state = ref.getSnapshot()
  if (!state || state.status !== 'success') {
    t.fail('expected a successful query snapshot')
    return
  }
  t.deepEqual(
    (state.data as Note[]).map(note => note.id),
    [1, 2, 3, 4, 5],
  )
  t.is((state.meta as { total: number }).total, 5)

  serviceState.entities.delete('1')
  figbird.queryStore.reapplyQuery(queryId, new Set())
  state = ref.getSnapshot()
  if (!state || state.status !== 'success') {
    t.fail('expected a successful query snapshot after removal')
    return
  }
  t.deepEqual(
    (state.data as Note[]).map(note => note.id),
    [2, 3, 4, 5],
  )
  t.is((state.meta as { total: number }).total, 4)
  t.false(serviceState.itemQueryIndex.get('1')?.has(queryId) ?? false)
  unsub()
})

test('query reapply uses canonical string keys for numeric item ids', async t => {
  const { figbird } = createApp()
  const ref = figbird.queryDesc(
    { serviceName: 'notes', method: 'find', params: { query: { tag: 'x' } } },
    { realtime: 'merge' },
  )
  const unsub = ref.subscribe(() => {})
  await settle()
  const queryId = ref.details().queryId
  const serviceState = figbird.getState().get('notes')!
  serviceState.entities.delete('1')
  serviceState.entities.set('1', {
    id: 1,
    text: 'string-keyed',
    rank: 1,
    tag: 'x',
    updatedAt: 2,
  })

  figbird.queryStore.reapplyQuery(queryId, new Set())
  let state = ref.getSnapshot()
  if (!state || state.status !== 'success') {
    t.fail('expected a successful query snapshot')
    return
  }
  t.deepEqual(
    (state.data as Note[]).map(note => note.id),
    [1, 2, 3, 4],
  )
  t.is((state.data as Note[])[0]?.text, 'string-keyed')

  serviceState.entities.delete('1')
  figbird.queryStore.reapplyQuery(queryId, new Set())
  state = ref.getSnapshot()
  if (!state || state.status !== 'success') {
    t.fail('expected a successful query snapshot after removal')
    return
  }
  t.deepEqual(
    (state.data as Note[]).map(note => note.id),
    [2, 3, 4],
  )
  t.false(serviceState.itemQueryIndex.get('1')?.has(queryId) ?? false)
  unsub()
})

test('query reapply routes server-maintained queries to reconciliation', async t => {
  const { figbird, notes } = createApp()
  const ref = figbird.queryDesc(
    { serviceName: 'notes', method: 'find' },
    { realtime: 'merge', server: true },
  )
  const unsub = ref.subscribe(() => {})
  await settle()
  const findCount = notes.counts.find

  figbird.queryStore.reapplyQuery(ref.details().queryId, new Set())
  await settle()
  t.is(notes.counts.find, findCount + 1)
  unsub()
})

test('underfilled window: removes merge locally', async t => {
  const { figbird, notes } = createApp()
  const { texts, total, unsub } = await watch(figbird, { $sort: { rank: 1 }, $limit: 10 })
  const finds = notes.counts.find

  serverRemove(notes, 3)
  await settle()

  t.is(notes.counts.find, finds)
  t.deepEqual(texts(), ['a', 'b', 'd'])
  t.is(total(), 3)
  unsub()
})

test('underfilled window: a patch that stops matching removes the row locally', async t => {
  const { figbird, notes } = createApp()
  const { texts, total, unsub } = await watch(figbird, {
    tag: 'x',
    $sort: { rank: 1 },
    $limit: 10,
  })
  const finds = notes.counts.find

  serverPatch(notes, { id: 2, text: 'b', rank: 2, tag: 'y', updatedAt: 2 })
  await settle()

  t.is(notes.counts.find, finds)
  t.deepEqual(texts(), ['a', 'c', 'd'])
  t.is(total(), 3)
  unsub()
})

test('a patched row entering the result set inserts locally', async t => {
  const { figbird, notes } = createApp()
  const { texts, total, unsub } = await watch(figbird, {
    tag: 'x',
    $sort: { rank: 1 },
    $limit: 10,
  })
  const finds = notes.counts.find

  // First event caches the entity without matching; the second flips it into the
  // result set — a provable enter with a known previous.
  serverPatch(notes, { id: 9, text: 'n', rank: 0, tag: 'y', updatedAt: 1 })
  await settle()
  t.deepEqual(texts(), ['a', 'b', 'c', 'd'])

  serverPatch(notes, { id: 9, text: 'n', rank: 0, tag: 'x', updatedAt: 2 })
  await settle()

  t.is(notes.counts.find, finds)
  t.deepEqual(texts(), ['n', 'a', 'b', 'c', 'd'])
  t.is(total(), 5)
  unsub()
})

test('create sorting into a full window inserts and evicts the overflow row', async t => {
  const { figbird, notes } = createApp()
  const { texts, total, unsub } = await watch(figbird, { $sort: { rank: 1 }, $limit: 3 })
  const finds = notes.counts.find

  serverCreate(notes, { id: 5, text: 'top', rank: 0, tag: 'x', updatedAt: 1 })
  await settle()

  t.is(notes.counts.find, finds)
  t.deepEqual(texts(), ['top', 'a', 'b'])
  t.is(total(), 5)
  unsub()
})

test('a create past a full window rechecks a total that includes unseen rows', async t => {
  const { figbird, notes } = createApp()
  const { texts, total, unsub } = await watch(figbird, { $sort: { rank: 1 }, $limit: 3 })
  const finds = notes.counts.find

  serverCreate(notes, { id: 5, text: 'z', rank: 99, tag: 'x', updatedAt: 1 })
  await settle()

  t.is(notes.counts.find, finds + 1)
  t.deepEqual(texts(), ['a', 'b', 'c'])
  t.is(total(), 5)
  unsub()
})

test('removal of a visible row from a full window refetches', async t => {
  const { figbird, notes } = createApp()
  const { texts, total, unsub } = await watch(figbird, { $sort: { rank: 1 }, $limit: 3 })
  const finds = notes.counts.find

  serverRemove(notes, 2)
  await settle()

  t.is(notes.counts.find, finds + 1)
  t.deepEqual(texts(), ['a', 'c', 'd'])
  t.is(total(), 3)
  unsub()
})

test('a full page keeps its rows until the refetch a removal or filter-out caused lands', async t => {
  for (const change of ['remove', 'filter out'] as const) {
    const { figbird, notes } = createApp()
    const { texts, total, unsub } = await watch(figbird, {
      tag: 'x',
      $sort: { rank: 1 },
      $limit: 3,
    })
    const find = notes.find.bind(notes)
    let release = (): void => {}
    const held = new Promise<void>(resolve => (release = resolve))
    notes.find = (async (params?: Parameters<typeof find>[0]) => {
      await held
      return find(params)
    }) as typeof notes.find

    if (change === 'remove') serverRemove(notes, 2)
    else serverPatch(notes, { id: 2, text: 'b', rank: 2, tag: 'y', updatedAt: 2 })
    await settle()
    t.deepEqual(texts(), ['a', 'b', 'c'], `${change}: the page is unchanged while it asks`)
    t.is(total(), 4)

    release()
    await settle()
    t.deepEqual(texts(), ['a', 'c', 'd'], `${change}: the new page replaces it whole`)
    t.is(total(), 3)
    unsub()
  }
})

test("a full page hides a row the user's own write removed, before the server answers", async t => {
  for (const change of ['remove', 'filter out'] as const) {
    const { figbird, notes } = createApp()
    const { texts, unsub } = await watch(figbird, { tag: 'x', $sort: { rank: 1 }, $limit: 3 })
    let release = (): void => {}
    const held = new Promise<void>(resolve => (release = resolve))
    const remove = notes.remove.bind(notes)
    const patch = notes.patch.bind(notes)
    notes.remove = (async (...args: Parameters<typeof remove>) => {
      await held
      return remove(...args)
    }) as typeof notes.remove
    notes.patch = (async (...args: Parameters<typeof patch>) => {
      await held
      return patch(...args)
    }) as typeof notes.patch

    const write =
      change === 'remove' ? figbird.m.notes.remove(2) : figbird.m.notes.patch(2, { tag: 'y' })
    await settle()
    t.deepEqual(texts(), ['a', 'c'], `${change}: hidden while the write is pending`)

    release()
    await write
    await settle()
    t.deepEqual(texts(), ['a', 'c', 'd'], `${change}: the server fills the page`)
    unsub()
  }
})

test('removal of a matching row after a full first page asks the server', async t => {
  const { figbird, notes } = createApp()
  const { texts, total, unsub } = await watch(figbird, { $sort: { rank: 1 }, $limit: 3 })
  const finds = notes.counts.find

  serverRemove(notes, 4)
  await settle()

  t.is(notes.counts.find, finds + 1)
  t.deepEqual(texts(), ['a', 'b', 'c'])
  t.is(total(), 3)
  unsub()
})

test('defaultSort places creates into windows without $sort', async t => {
  const { figbird, notes } = createApp({ defaultSort: { rank: 1 } })
  const underfilled = await watch(figbird, { $limit: 10 })
  const full = await watch(figbird, { $limit: 3 })
  const finds = notes.counts.find

  serverCreate(notes, { id: 5, text: 'n', rank: 2.5, tag: 'x', updatedAt: 1 })
  await settle()

  t.is(notes.counts.find, finds)
  t.deepEqual(underfilled.texts(), ['a', 'b', 'n', 'c', 'd'])
  t.deepEqual(full.texts(), ['a', 'b', 'n'])
  underfilled.unsub()
  full.unsub()
})

test('a configured compare places creates like the backend orders them', async t => {
  // Postgres sorts nulls last ascending; the default comparator sorts them first,
  // which would insert the row at the top of the full window and evict 'c'.
  const nullsLast: ValueComparator = (a, b) =>
    a == null ? (b == null ? 0 : 1) : b == null ? -1 : compareValues(a, b)
  const { figbird, notes } = createApp({ compare: nullsLast })
  const { texts, total, unsub } = await watch(figbird, { $sort: { rank: 1 }, $limit: 3 })
  const finds = notes.counts.find

  serverCreate(notes, { id: 5, text: 'n', rank: null, tag: 'x', updatedAt: 1 })
  t.deepEqual(texts(), ['a', 'b', 'c'], 'the off-page row never displaces a visible row')
  await settle()

  t.is(notes.counts.find, finds + 1, 'only the total needs verification')
  t.deepEqual(texts(), ['a', 'b', 'c'])
  t.is(total(), 5)
  unsub()
})

test('without order knowledge, underfilled first pages append and full windows refetch', async t => {
  const { figbird, notes } = createApp()
  const underfilled = await watch(figbird, { $limit: 10 })
  const full = await watch(figbird, { $limit: 3 })
  const finds = notes.counts.find

  serverCreate(notes, { id: 5, text: 'n', rank: 2.5, tag: 'x', updatedAt: 1 })
  await settle()

  // Membership is certain for the underfilled window (it is the complete result
  // set) — the item appends; the full window cannot be placed and refetches.
  t.deepEqual(underfilled.texts(), ['a', 'b', 'c', 'd', 'n'])
  t.is(underfilled.total(), 5)
  t.is(notes.counts.find, finds + 1)
  underfilled.unsub()
  full.unsub()
})

test('$skip windows: in-place patches merge, page-start shifts refetch', async t => {
  const { figbird, notes } = createApp()
  const { texts, unsub } = await watch(figbird, { $sort: { rank: 1 }, $limit: 2, $skip: 2 })
  t.deepEqual(texts(), ['c', 'd'])
  const finds = notes.counts.find

  serverPatch(notes, { id: 3, text: 'c2', rank: 3, tag: 'x', updatedAt: 2 })
  await settle()
  t.is(notes.counts.find, finds)
  t.deepEqual(texts(), ['c2', 'd'])

  // A create sorting before the page shifts everything — must refetch.
  serverCreate(notes, { id: 5, text: 'top', rank: 0, tag: 'x', updatedAt: 1 })
  await settle()
  t.is(notes.counts.find, finds + 1)
  t.deepEqual(texts(), ['b', 'c2'])
  unsub()
})

test('$sort-only queries are maintained fully locally', async t => {
  const { figbird, notes } = createApp()
  const { texts, unsub } = await watch(figbird, { $sort: { rank: 1 } })
  const finds = notes.counts.find

  serverCreate(notes, { id: 5, text: 'n', rank: 2.5, tag: 'x', updatedAt: 1 })
  await settle()
  serverRemove(notes, 4)
  await settle()

  t.is(notes.counts.find, finds)
  t.deepEqual(texts(), ['a', 'b', 'n', 'c'])
  unsub()
})

test('a create tied with the boundary row of a full window refetches', async t => {
  const { figbird, notes } = createApp()
  const { texts, unsub } = await watch(figbird, { $sort: { rank: 1 }, $limit: 3 })
  const finds = notes.counts.find

  // Ties with the last visible row: the server's tiebreak decides membership.
  serverCreate(notes, { id: 5, text: 'tie', rank: 3, tag: 'x', updatedAt: 1 })
  await settle()

  t.is(notes.counts.find, finds + 1)
  t.is(texts().length, 3)
  unsub()
})

// A find without `$limit` against a paginated service gets the server's default page
// size. A page the server truncated is a window, not the complete result.

test('server page cap: a $sort-only page checks off-page totals and refills after a removal', async t => {
  const { figbird, notes } = createApp({ defaultLimit: 2 })
  const { texts, total, unsub } = await watch(figbird, { $sort: { rank: 1 } })
  t.deepEqual(texts(), ['a', 'b'])
  t.is(total(), 4)
  const finds = notes.counts.find

  // The new row sorts beyond the visible page and may already be counted.
  serverCreate(notes, { id: 9, text: 'z', rank: 9, tag: 'x', updatedAt: 1 })
  await settle()
  t.is(notes.counts.find, finds + 1)
  t.deepEqual(texts(), ['a', 'b'])
  t.is(total(), 5)

  // The row that slides into the page is unseen, so the removal refetches.
  serverRemove(notes, 1)
  await settle()
  t.is(notes.counts.find, finds + 2)
  t.deepEqual(texts(), ['b', 'c'])
  t.is(total(), 4)
  unsub()
})

test('server page cap: a create sorting inside the page evicts the overflow row', async t => {
  const { figbird, notes } = createApp({ defaultLimit: 2 })
  const { texts, total, unsub } = await watch(figbird, { $sort: { rank: 1 } })
  const finds = notes.counts.find

  serverCreate(notes, { id: 5, text: 'n', rank: 1.5, tag: 'x', updatedAt: 1 })
  await settle()

  t.is(notes.counts.find, finds)
  t.deepEqual(texts(), ['a', 'n'])
  t.is(total(), 5)
  unsub()
})

test('server page cap: a plain filter page refills after a removal', async t => {
  const { figbird, notes } = createApp({ defaultLimit: 2 })
  const { texts, total, unsub } = await watch(figbird, { tag: 'x' })
  t.deepEqual(texts(), ['a', 'b'])
  const finds = notes.counts.find

  serverRemove(notes, 1)
  await settle()

  t.is(notes.counts.find, finds + 1)
  t.deepEqual(texts(), ['b', 'c'])
  t.is(total(), 3)
  unsub()
})

test('server page cap: a plain filter page does not grow past the cap', async t => {
  const { figbird, notes } = createApp({ defaultLimit: 2 })
  const { texts, unsub } = await watch(figbird, { tag: 'x' })

  // Without order knowledge the create's place in a full page is unprovable.
  serverCreate(notes, { id: 9, text: 'z', rank: 9, tag: 'x', updatedAt: 1 })
  await settle()

  t.deepEqual(texts(), ['a', 'b'])
  unsub()
})

test('an observed default cap survives a complete refetch and bounds subsequent creates', async t => {
  const { figbird, notes } = createApp({ defaultLimit: 2 })
  const { texts, total, unsub } = await watch(figbird, { tag: 'x' })
  t.teardown(unsub)
  serverRemove(notes, 1)
  await settle()
  serverRemove(notes, 2)
  await settle()
  t.deepEqual(texts(), ['c', 'd'])
  t.is(total(), 2)

  serverCreate(notes, { id: 5, text: 'e', rank: 5, tag: 'x', updatedAt: 1 })
  await settle()
  t.deepEqual(texts(), ['c', 'd'])
  t.is(total(), 3)
  const inspected = figbird.inspect()[0]!
  t.is(inspected.classification, 'server-window')
  t.is(inspected.realtimeStrategy, 'refetch')
})

test('server page cap: an in-place patch still merges without a refetch', async t => {
  for (const query of [{ $sort: { rank: 1 } }, { tag: 'x' }]) {
    const { figbird, notes } = createApp({ defaultLimit: 2 })
    const { texts, total, unsub } = await watch(figbird, query)
    const finds = notes.counts.find

    serverPatch(notes, { id: 2, text: 'b2', rank: 2, tag: 'x', updatedAt: 2 })
    await settle()

    t.is(notes.counts.find, finds)
    t.deepEqual(texts(), ['a', 'b2'])
    t.is(total(), 4)
    unsub()
  }
})

test('server page cap: a $skip page without $limit is capped past its offset', async t => {
  const { figbird, notes } = createApp({ defaultLimit: 2 })
  const { texts, unsub } = await watch(figbird, { $sort: { rank: 1 }, $skip: 1 })
  t.deepEqual(texts(), ['b', 'c'])
  const finds = notes.counts.find

  serverRemove(notes, 2)
  await settle()

  t.is(notes.counts.find, finds + 1)
  t.deepEqual(texts(), ['c', 'd'])
  unsub()
})

test('an unpaginated array response is the complete result', async t => {
  for (const query of [{ $sort: { rank: 1 } }, { tag: 'x' }]) {
    const { figbird, notes } = createApp()
    const find = notes.find.bind(notes)
    // A service without pagination answers with a bare array.
    notes.find = (async (params?: Parameters<typeof find>[0]) =>
      (await find(params)).data) as unknown as typeof notes.find
    const { texts, unsub } = await watch(figbird, query)
    t.deepEqual(texts(), ['a', 'b', 'c', 'd'])
    const finds = notes.counts.find

    serverRemove(notes, 1)
    await settle()
    serverCreate(notes, { id: 9, text: 'z', rank: 9, tag: 'x', updatedAt: 1 })
    await settle()

    t.is(notes.counts.find, finds)
    t.deepEqual(texts(), ['b', 'c', 'd', 'z'])
    unsub()
  }
})

test('a page holding the whole result is complete, even at the page size', async t => {
  for (const query of [{ $sort: { rank: 1 } }, { tag: 'x' }]) {
    // total === rows.length === limit: the server truncated nothing.
    const { figbird, notes } = createApp({ defaultLimit: 4 })
    const { texts, total, unsub } = await watch(figbird, query)
    t.deepEqual(texts(), ['a', 'b', 'c', 'd'])
    t.is(total(), 4)
    const finds = notes.counts.find

    serverRemove(notes, 1)
    await settle()
    t.is(notes.counts.find, finds)
    t.deepEqual(texts(), ['b', 'c', 'd'])
    t.is(total(), 3)

    serverCreate(notes, { id: 9, text: 'z', rank: 9, tag: 'x', updatedAt: 1 })
    await settle()
    t.is(notes.counts.find, finds)
    t.deepEqual(texts(), ['b', 'c', 'd', 'z'])
    t.is(total(), 4)
    unsub()
  }
})

test('server page cap: .all() drains every page and stays complete', async t => {
  const { figbird, notes } = createApp({ defaultLimit: 2 })
  const ref = figbird.queryDesc(
    { serviceName: 'notes', method: 'find', params: { query: { tag: 'x' } } },
    { realtime: 'merge', allPages: true },
  )
  const unsub = ref.subscribe(() => {})
  await settle()
  const texts = () => ((ref.getSnapshot()?.data ?? []) as Note[]).map(note => note.text)
  t.deepEqual(texts(), ['a', 'b', 'c', 'd'])
  const finds = notes.counts.find

  serverRemove(notes, 1)
  await settle()
  serverCreate(notes, { id: 9, text: 'z', rank: 9, tag: 'x', updatedAt: 1 })
  await settle()

  t.is(notes.counts.find, finds)
  t.deepEqual(texts(), ['b', 'c', 'd', 'z'])
  unsub()
})

test('server page cap: query reapply reconciles instead of rebuilding from the entity cache', async t => {
  const { figbird, notes } = createApp({ defaultLimit: 2 })
  const ref = figbird.queryDesc(
    { serviceName: 'notes', method: 'find', params: { query: { tag: 'x' } } },
    { realtime: 'merge' },
  )
  const unsub = ref.subscribe(() => {})
  await settle()
  const finds = notes.counts.find
  // A matching entity another query cached must not join the capped page locally.
  figbird
    .getState()
    .get('notes')!
    .entities.set('4', { id: 4, text: 'd', rank: 4, tag: 'x', updatedAt: 1 })

  figbird.queryStore.reapplyQuery(ref.details().queryId, new Set())
  t.deepEqual(
    ((ref.getSnapshot()?.data ?? []) as Note[]).map(note => note.text),
    ['a', 'b'],
  )
  await settle()
  t.is(notes.counts.find, finds + 1)
  unsub()
})

test('server page cap: in-flight removal replayed onto a capped page removes the visible row', async t => {
  const { figbird, notes } = createApp({ defaultLimit: 2 })
  t.teardown(() => figbird.dispose())
  const captured = deferred<void>()
  const releaseResponse = deferred<void>()
  const originalFind = notes.find.bind(notes)
  notes.find = async params => {
    const snapshot = await originalFind(params)
    captured.resolve()
    await releaseResponse.promise
    return snapshot
  }

  const ref = figbird.queryDesc(
    { serviceName: 'notes', method: 'find', params: { query: { tag: 'x' } } },
    { realtime: 'merge' },
  )
  const snapshots: Array<{ ids: number[]; total: number | undefined }> = []
  t.teardown(
    ref.subscribe(state => {
      if (state.status === 'success') {
        snapshots.push({ ids: state.data.map(row => row.id), total: state.meta.total })
      }
    }),
  )
  await captured.promise

  // The response has already captured rows [1, 2] and total 4.
  serverRemove(notes, 1)
  await flushTasks()
  notes.find = originalFind
  releaseResponse.resolve()
  await flushTasks()

  // Inspect the first published success, before a trailing refetch can hide a missed replay.
  t.deepEqual(snapshots[0], { ids: [2], total: 3 })
})

test('server page cap: stale-entity rebase keeps capped page membership intact', async t => {
  const { figbird, notes } = createApp({ defaultLimit: 2 })
  // Cache entity 1 via a get query, then update it to a newer revision that no
  // longer matches tag: 'x' while the find response still returns the stale row.
  const getRef = figbird.queryDesc(
    { serviceName: 'notes', method: 'get', resourceId: 1 },
    { realtime: 'merge' },
  )
  const unsubGet = getRef.subscribe(() => {})
  await settle()
  notes.emit('patched', { id: 1, text: 'a', rank: 1, tag: 'other', updatedAt: 5 })
  await settle()

  const ref = figbird.queryDesc(
    { serviceName: 'notes', method: 'find', params: { query: { tag: 'x' } } },
    { realtime: 'merge' },
  )
  const unsub = ref.subscribe(() => {})
  await settle()

  // Server returned [1(v1), 2(v1)] with total 4 (observed cap 2). Because the
  // page is treated as a server-window (not local-exact), rebaseMembership is
  // disabled and the newer entity is kept in place rather than shrinking the page.
  const rows = (ref.getSnapshot()?.data ?? []) as Note[]
  t.is(rows.length, 2)
  t.is(rows[0]?.id, 1)
  t.is(rows[0]?.tag, 'other')
  unsub()
  unsubGet()
})

test('server page cap: a larger server response clears a previously observed cap', async t => {
  let limit = 2
  const feathers = mockFeathers({ notes: { data: seed() } }, { queryAwareFind: true })
  const notes = feathers.service('notes')
  const originalFind = notes.find.bind(notes)
  notes.find = async params => {
    const res = await originalFind({
      ...params,
      query: { ...(params?.query ?? {}), $limit: limit },
    })
    return res
  }
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    eventBatchInterval: 0,
    reconcileCooldown: 0,
  })

  const { texts, unsub } = await watch(figbird, { tag: 'x' })
  t.deepEqual(texts(), ['a', 'b'])
  t.is(figbird.inspect()[0]?.classification, 'server-window')

  // Server raises its default page size to 10; refetch disproves cap 2.
  limit = 10
  await figbird.refetch('notes')
  await settle()

  t.deepEqual(texts(), ['a', 'b', 'c', 'd'])
  t.is(figbird.inspect()[0]?.classification, 'local-exact')
  t.is(figbird.inspect()[0]?.realtimeStrategy, 'merge')

  const finds = notes.counts.find
  serverCreate(notes, { id: 9, text: 'z', rank: 9, tag: 'x', updatedAt: 1 })
  await settle()
  t.is(notes.counts.find, finds)
  t.deepEqual(texts(), ['a', 'b', 'c', 'd', 'z'])
  unsub()
})

test('server page cap: a $skip page without $limit retains its observed cap', async t => {
  const { figbird, notes } = createApp({ defaultLimit: 2 })
  const { texts, unsub } = await watch(figbird, { tag: 'x', $skip: 1 })
  t.deepEqual(texts(), ['b', 'c'])
  t.is(figbird.inspect()[0]?.classification, 'server-window')

  // Removing row 4 leaves total 3 (skip 1 + 2 rows = 3 -> no longer truncated),
  // but the previously observed cap of 2 must still be retained.
  serverRemove(notes, 4)
  await figbird.refetch('notes')
  await settle()
  t.deepEqual(texts(), ['b', 'c'])
  t.is(figbird.inspect()[0]?.classification, 'server-window')

  // Creating a new row must not grow the page past the retained cap of 2.
  serverCreate(notes, { id: 9, text: 'z', rank: 9, tag: 'x', updatedAt: 1 })
  await settle()
  t.true(texts().length <= 2)
  unsub()
})

test('duplicate removal echo on an underfilled first page does not drift total or refetch', async t => {
  const { figbird, notes } = createApp({ defaultLimit: 10 })
  const { texts, total, unsub } = await watch(figbird, { $sort: { rank: 1 }, $limit: 10 })
  t.teardown(unsub)
  t.deepEqual(texts(), ['a', 'b', 'c', 'd'])
  t.is(total(), 4)
  const finds = notes.counts.find

  const removed = notes.data[4]!
  serverRemove(notes, 4)
  await settle()
  t.deepEqual(texts(), ['a', 'b', 'c'])
  t.is(total(), 3)
  t.is(notes.counts.find, finds)

  // A duplicate removal echo for the already-removed row must be a no-op.
  notes.emit('removed', removed)
  await settle()
  t.deepEqual(texts(), ['a', 'b', 'c'])
  t.is(total(), 3)
  t.is(notes.counts.find, finds)
})

test('inactive realtime: refetch query marks pending on events and refetches on re-subscribe', async t => {
  const { figbird, notes } = createApp()
  t.teardown(() => figbird.dispose())

  const ref = figbird.queryDesc(
    { serviceName: 'notes', method: 'find', query: { tag: 'x' } },
    { realtime: 'refetch', fetchPolicy: 'cache-first' },
  )
  const unsub1 = ref.subscribe(() => {})
  await settle()
  t.is(notes.counts.find, 1)
  unsub1()

  // Emit while the query is inactive (0 subscribers) but retained within gcTime.
  serverCreate(notes, { id: 9, text: 'z', rank: 9, tag: 'x', updatedAt: 1 })
  await settle()
  t.is(notes.counts.find, 1)

  // Re-subscribing within staleTime must still refetch because the realtime event invalidated it.
  const unsub2 = ref.subscribe(() => {})
  t.teardown(unsub2)
  await settle()
  t.is(notes.counts.find, 2)
})

test('uncached patch refetches filtered full/$limit: 0 windows but not unfiltered ones', async t => {
  const { figbird, notes } = createApp()
  t.teardown(() => figbird.dispose())

  // Unfiltered full first page and unfiltered $limit: 0 count query: existing rows are
  // already counted, so patching an uncached row past the window must not refetch.
  const unfilteredCount = await watch(figbird, { $limit: 0 })
  t.teardown(unfilteredCount.unsub)
  const unfilteredTop = await watch(figbird, { $sort: { rank: 1 }, $limit: 2 })
  t.teardown(unfilteredTop.unsub)

  // Filtered full first page and filtered $limit: 0 count query: prior membership of an
  // uncached row is unknown, so patching it to match must refetch to keep total exact.
  const filteredCount = await watch(figbird, { tag: 'x', $limit: 0 })
  t.teardown(filteredCount.unsub)
  const filteredTop = await watch(figbird, { tag: 'x', $sort: { rank: 1 }, $limit: 2 })
  t.teardown(filteredTop.unsub)

  // Patching an uncached existing row (id 4, rank 4 > last) with an unsorted text edit
  // must NOT refetch the unfiltered windows, and only the filtered ones refetch.
  let findsBefore = notes.counts.find
  serverPatch(notes, { id: 4, text: 'd2', rank: 4, tag: 'x', updatedAt: 2 })
  await settle()
  t.is(notes.counts.find, findsBefore + 2, 'only the two filtered windows refetch')
  t.is(unfilteredCount.total(), 4)
  t.is(unfilteredTop.total(), 4)
  t.deepEqual(unfilteredTop.texts(), ['a', 'b'])

  // Patching a never-cached row into tag: 'x' updates totals on the filtered windows.
  findsBefore = notes.counts.find
  serverPatch(notes, { id: 99, text: 'z', rank: 99, tag: 'x', updatedAt: 2 })
  await settle()
  t.is(notes.counts.find, findsBefore + 2)
  t.is(filteredCount.total(), 5)
  t.is(filteredTop.total(), 5)
})

test('underfilled final offset page does not decrement total on out-of-range removal echo', async t => {
  const { figbird, notes } = createApp()
  t.teardown(() => figbird.dispose())

  // Seed has ranks 1, 2, 3, 4. skip: 2, limit: 5 returns 2 rows (underfilled final page), total: 4.
  const page = await watch(figbird, { $sort: { rank: 1 }, $skip: 2, $limit: 5 })
  t.teardown(page.unsub)
  t.deepEqual(page.texts(), ['c', 'd'])
  t.is(page.total(), 4)

  // Stale/duplicate removal echo for an invisible row sorting past `last` must not push total below 4.
  notes.emit('removed', { id: 99, text: 'ghost', rank: 99, tag: 'x', updatedAt: 1 })
  await settle()
  t.is(page.total(), 4)
  t.deepEqual(page.texts(), ['c', 'd'])
})

test('an unseen row leaving a filter refreshes both the count and a full first page', async t => {
  const { figbird, notes } = createApp()
  t.teardown(() => figbird.dispose())
  const count = await watch(figbird, { tag: 'x', $limit: 0 })
  const page = await watch(figbird, { tag: 'x', $limit: 2, $sort: { rank: 1 } })
  t.is(count.total(), 4)
  serverPatch(notes, { id: 4, rank: 4, text: 'd', tag: 'y', updatedAt: 2 })
  await flushTasks()
  t.is(count.total(), 3)
  t.is(page.total(), 3)
  t.deepEqual(page.texts(), ['a', 'b'])
})

test('a fetch before a patch event still shifts an offset page when an earlier row leaves', async t => {
  const { figbird, notes } = createApp()
  t.teardown(() => figbird.dispose())
  const list = await watch(figbird, {})
  const page = await watch(figbird, { tag: 'x', $sort: { rank: 1 }, $skip: 1, $limit: 2 })
  t.deepEqual(page.texts(), ['b', 'c'])
  const changed = { ...seed()[1]!, tag: 'y', updatedAt: 2 }
  notes.data[1] = changed
  await list.refetch()
  await flushTasks()
  notes.emit('patched', changed)
  await flushTasks()
  t.deepEqual(page.texts(), ['c', 'd'])
  t.is(page.total(), 3)
})

test('a row first seen by a sibling fetch may still be new to a filtered count', async t => {
  const { figbird, notes } = createApp()
  t.teardown(() => figbird.dispose())
  notes.data[4] = { ...seed()[4]!, tag: 'y' }
  const page = await watch(figbird, { tag: 'x', $sort: { rank: 1 }, $limit: 2 })
  t.is(page.total(), 3)
  const changed = { ...seed()[4]!, updatedAt: 2 }
  notes.data[4] = changed
  await watch(figbird, { id: 4 })
  notes.emit('patched', { ...changed })
  await flushTasks()
  t.is(page.total(), 4)
})

for (const optimistic of [true, false]) {
  test(`an off-page write and its echo leave an unrelated filtered page alone (optimistic: ${optimistic})`, async t => {
    const { figbird, notes } = createApp()
    t.teardown(() => figbird.dispose())
    notes.data[4] = { ...seed()[4]!, tag: 'y' }
    await watch(figbird, { id: 4 })
    const page = await watch(figbird, { tag: 'x', $sort: { rank: 1 }, $limit: 2 })
    const finds = notes.counts.find
    const mutation = optimistic ? figbird.m.notes : figbird.m.notes.confirmed
    await mutation.patch(4, { text: 'updated' })
    await flushTasks()
    t.is(page.total(), 3)
    t.is(notes.counts.find - finds, 0)
  })
}

test('patching an uncached row into the first page does not count it a second time', async t => {
  const { figbird, notes } = createApp()
  t.teardown(() => figbird.dispose())
  const page = await watch(figbird, { tag: 'x', $sort: { rank: 1 }, $limit: 2 })
  notes.patch = async () => {
    const changed = { ...seed()[4]!, rank: 0, updatedAt: 2 }
    notes.data[4] = changed
    return changed
  }
  await figbird.m.notes.patch(4, { rank: 0 })
  await flushTasks()
  t.deepEqual(page.texts(), ['d', 'a'])
  t.is(page.total(), 4)
})

for (const type of ['created', 'patched'] as const) {
  test(`a page can already count an unseen row before its ${type} event arrives`, async t => {
    const { figbird, notes } = createApp()
    t.teardown(() => figbird.dispose())
    if (type === 'patched') {
      notes.data[4] = { ...seed()[4]!, tag: 'y' }
      await watch(figbird, { id: 4 })
    } else {
      delete notes.data[4]
    }
    const page = await watch(figbird, { tag: 'x', $sort: { rank: 1 }, $limit: 2 })
    const count = await watch(figbird, { tag: 'x', $limit: 0 })
    t.is(page.total(), 3)
    const row = { ...seed()[4]!, updatedAt: 2 }
    notes.data[4] = row
    page.refetch()
    count.refetch()
    await flushTasks()
    t.is(page.total(), 4)
    t.is(count.total(), 4)
    notes.emit(type, row)
    await flushTasks()
    t.is(page.total(), 4)
    t.is(count.total(), 4)
  })
}
