import test from 'ava'
import { EventEmitter } from 'node:events'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib/index.js'
import { canonicalSliceKey, CoverageLedger, queryNarrowsSlice } from '../lib/core/coverageLedger.js'
import { compileQueryMaintenance } from '../lib/core/queryMaintenance.js'
import type { Query } from '../lib/core/queryTypes.js'
import { compareValues } from '../lib/core/sort.js'
import { mockFeathers, waitFor, type TestItem } from './helpers.js'

interface Person extends TestItem {
  id: number
  name: string
  status: string
  teamId: number
}

function makeAllQuery(
  queryId: string,
  filter: Record<string, unknown>,
  rowIds: string[] = [],
): Query<unknown, Record<string, unknown>, unknown> {
  const desc = { serviceName: 'people', method: 'find' as const, params: { query: filter } }
  const config = { allPages: true, realtime: 'merge' as const, fetchPolicy: 'swr' as const }
  const maintenance = compileQueryMaintenance({
    desc,
    config,
    defaultSort: undefined,
    compare: compareValues,
    localOperators: new Set(),
    matcher: () => () => true,
  })
  return {
    queryId,
    desc,
    config,
    maintenance,
    pending: false,
    state: {
      status: 'success',
      data: [],
      meta: {},
      isFetching: false,
      error: null,
    },
    rows: { kind: 'entities', ids: rowIds, data: [] },
  }
}

test('CoverageLedger: canonicalSliceKey unifies $sort variants and equivalent $in sets while keeping null distinct', t => {
  const k1 = canonicalSliceKey({ rest: {}, filter: { status: 'active' } })
  const k2 = canonicalSliceKey({ rest: {}, filter: { status: 'active', $sort: { name: 1 } } })
  const k3 = canonicalSliceKey({ rest: {}, filter: { status: { $in: ['active'] } } })
  const k4 = canonicalSliceKey({
    rest: {},
    filter: { status: { $in: ['archived', 'active', 'active'] } },
  })
  const k5 = canonicalSliceKey({
    rest: {},
    filter: { status: { $in: ['active', 'archived'] }, $sort: { id: -1 } },
  })
  const kNull = canonicalSliceKey({ rest: {}, filter: { status: null } })
  const kInNull = canonicalSliceKey({ rest: {}, filter: { status: { $in: [null] } } })

  t.is(k1, k2, '$sort does not change slice identity')
  t.is(k1, k3, 'scalar and single-element $in share one slice')
  t.is(k4, k5, 'reordered/duplicated $in values share one slice')
  t.not(k1, k4)
  t.not(kNull, kInNull, 'SQL = NULL and IN (NULL) never collapse into one slice')
})

test('CoverageLedger: strictly narrower child slice can never vouch back for its broader parent', t => {
  const ledger = new CoverageLedger()
  const broad = makeAllQuery('q/broad', { status: { $in: ['active', 'archived'] } }, ['1', '2'])
  const narrow = makeAllQuery('q/narrow', { status: 'active' }, ['1'])

  const broadCommit = ledger.commitServerQuery(
    broad,
    [],
    ledger.seq('people'),
    100,
    () => undefined,
  )
  t.truthy(broadCommit)
  ledger.commitLocalQuery(narrow, broadCommit!.slice.key, ledger.seq('people'), 100)

  // Both slices are trusted now.
  t.is(ledger.trustedSlices('people').length, 2)

  // Invalidate broad: narrow stays trusted for narrower queries, but NEVER covers broad!
  ledger.requireQuery('people', broad.queryId)
  t.false(ledger.isSliceTrusted('people', broadCommit!.slice))
  t.is(ledger.coveringSliceForFind(broad), null, 'narrow slice must never cover broader parent')

  const evenNarrower = makeAllQuery('q/even-narrower', { status: 'active', teamId: 2 })
  const covering = ledger.coveringSliceForFind(evenNarrower)
  t.truthy(covering)
  t.true(queryNarrowsSlice(evenNarrower, covering!))
})

test('CoverageLedger: twin lists share one slice, survive one twin vacuuming, and invalidate together', t => {
  const ledger = new CoverageLedger()
  const plain = makeAllQuery('q/plain', { status: 'active' }, ['1', '2'])
  const sorted = makeAllQuery('q/sorted', { status: 'active', $sort: { name: 1 } }, ['1', '2'])

  const sliceA = ledger.registerQuery(plain)!
  const sliceB = ledger.registerQuery(sorted)!
  t.is(sliceA, sliceB, 'twins map to the exact same CoverageSlice instance')

  ledger.commitServerQuery(plain, [], ledger.seq('people'), 100, () => undefined)
  t.true(ledger.isSliceTrusted('people', sliceA))

  // Invalidating one twin invalidates their shared slice (no stale twin vouching).
  ledger.requireQuery('people', sorted.queryId)
  t.false(ledger.isSliceTrusted('people', sliceA))

  // Re-committing through sorted makes the shared slice trusted again.
  ledger.commitServerQuery(sorted, ['1', '2'], ledger.seq('people'), 200, () => undefined)
  t.true(ledger.isSliceTrusted('people', sliceA))

  // Vacuuming plain keeps the shared slice alive because sorted still owns it.
  ledger.unregisterQuery('people', plain.queryId)
  t.true(ledger.isSliceTrusted('people', sliceA))
  t.is(ledger.coveringSliceForFind(makeAllQuery('q/sub', { status: 'active', teamId: 1 })), sliceA)

  // Vacuuming the last owner removes the slice and wakes any waiters.
  ledger.addWaiter('people', sliceA.key, 'q/waiter')
  const woken = ledger.unregisterQuery('people', sorted.queryId)
  t.deepEqual(woken, ['q/waiter'])
  t.is(ledger.trustedSlices('people').length, 0)
})

test('integration: twin lists survive vacuum of the original loader and still answer narrower reads locally', async t => {
  const schema = createSchema({ services: { people: service<{ item: Person }>() } })
  const { q } = createHooks(schema)
  const feathers = mockFeathers(
    {
      people: {
        data: {
          1: { id: 1, name: 'Ada', status: 'active', teamId: 1 },
          2: { id: 2, name: 'Alan', status: 'active', teamId: 2 },
        },
      },
    },
    { queryAwareFind: true },
  )
  const io = new EventEmitter()
  ;(feathers as unknown as { io: EventEmitter }).io = io
  const people = feathers.service('people')
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    eventBatchInterval: 0,
    reconcileCooldown: 0,
    reconnectJitter: 0,
    gcTime: 10,
    retry: false,
  })
  t.teardown(() => figbird.dispose())

  const plain = figbird.query(q.people.where({ status: 'active' }).all())
  const unsubPlain = plain.subscribe(() => {})
  await waitFor(() => plain.getSnapshot().status === 'success', 'plain load')

  const sorted = figbird.query(q.people.where({ status: 'active' }).orderBy('name').all())
  t.teardown(sorted.subscribe(() => {}))
  await waitFor(() => sorted.getSnapshot().status === 'success', 'sorted twin load')
  t.is(people.counts.find, 1, 'twin seeded locally from shared slice')

  // Unmount plain and let GC vacuum it; sorted still owns the shared CoverageSlice.
  unsubPlain()
  await new Promise(resolve => setTimeout(resolve, 40))

  const narrow = figbird.query(q.people.where({ status: 'active', teamId: 2 }).all())
  t.teardown(narrow.subscribe(() => {}))
  await waitFor(() => narrow.getSnapshot().status === 'success', 'narrower read')
  t.is(people.counts.find, 1, 'shared slice stayed trusted after first twin was GCd')
  t.deepEqual(
    (narrow.getSnapshot().data as Person[]).map(p => p.id),
    [2],
  )
})
