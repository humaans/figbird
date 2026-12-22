import { EventEmitter } from 'node:events'
import test from 'ava'
import { createSchema, FeathersAdapter, Figbird, service } from '../lib/index.js'
import type { FeathersClientLike } from '../lib/adapters/feathers.js'
import { parseSnapshot } from '../lib/adapters/snapshots.js'
import { TestClock } from './clock.js'
import { createRng } from './fuzz-prng.js'
import { TransactionServer, type Row } from './transactionServer.js'

const schema = createSchema({ services: { items: service<{ item: Row }>() } })

/** Run one random history on a fresh client and compare every screen with the server. */
async function run(seed: number, snapshots: boolean) {
  const rng = createRng(seed)
  const clock = new TestClock()
  const server = new TransactionServer(clock, createRng(seed + 1_000_000), snapshots)
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(
      { service: () => server.service } as unknown as FeathersClientLike,
      {
        snapshots,
      },
    ),
    clock,
  })
  const active = figbird.q.items.where({ active: true }).orderBy('rank').orderBy('id')
  const lists = [
    { ref: figbird.query(active.all()), query: { active: true, $sort: { rank: 1, id: 1 } } },
    {
      ref: figbird.query(active.limit(2)),
      query: { active: true, $sort: { rank: 1, id: 1 }, $limit: 2 },
    },
    {
      ref: figbird.query(active.skip(2).limit(2)),
      query: { active: true, $sort: { rank: 1, id: 1 }, $skip: 2, $limit: 2 },
    },
    {
      ref: figbird.query(figbird.q.items.orderBy('rank').orderBy('id').server()),
      query: { $sort: { rank: 1, id: 1 } },
    },
  ] as const
  const detail = figbird.query(figbird.q.items.get(1))
  let rollbacks = 0
  let shown = 0
  detail.subscribe(state => {
    const at = (state.data as Row | null)?.updatedAt ?? 0
    if (at < shown) rollbacks++
    else shown = at
  })
  for (const { ref } of lists) ref.subscribe(() => {})
  await clock.advance(1000)
  const initial = server.reads
  try {
    let nextId = 7
    for (let step = 0; step < 12; step++) {
      const id = 1 + rng.int(nextId - 1)
      const patch = rng.pick<Partial<Row>>([
        { title: `t${step}` },
        { active: rng.bool() },
        { rank: rng.int(80) + step / 100 },
      ])
      const kind = rng.int(10)
      if (kind < 4) {
        if (server.rows.has(id)) void figbird.m.items.patch(id, patch).catch(() => {})
      } else if (kind < 7) void server.write([{ id: server.rows.has(id) ? id : 1, patch }])
      else if (kind < 8) {
        const other = 1 + rng.int(6)
        void server.write([
          { id: 1, patch },
          ...(other !== 1 && server.rows.has(other)
            ? [{ id: other, patch: { active: true } }]
            : []),
        ])
      } else if (kind < 9) void server.write([{ id: nextId++, patch: { rank: rng.int(80) } }])
      else if (id !== 1) void server.write([{ id, patch: null }])
      await clock.advance(rng.int(1500))
    }
    await clock.advance(20_000)
    const problems: string[] = []
    for (const { ref, query } of lists) {
      const { data, error } = ref.getSnapshot()
      const expected = server.list(query).data
      if (error || JSON.stringify(data) !== JSON.stringify(expected))
        problems.push(
          `${JSON.stringify(query)}: ${error?.message ?? ''} ${JSON.stringify(data)} expected ${JSON.stringify(expected)}`,
        )
    }
    if (JSON.stringify(detail.getSnapshot().data) !== JSON.stringify(server.rows.get(1)))
      problems.push('detail')
    return { problems, reads: server.reads - initial, rollbacks }
  } finally {
    figbird.dispose()
  }
}

test('a snapshot includes only the transactions that had committed', t => {
  const sees = parseSnapshot('100:105:100,103')!
  t.deepEqual(
    ['99', '100', '101', '102', '103', '104', '105', '18446744073709551615'].filter(sees),
    ['99', '101', '102', '104'],
  )
  t.true(parseSnapshot('18446744073709551000:18446744073709551000:')!('18446744073709550999'))
  for (const invalid of [undefined, 4, '', '1:2', 'a:b:']) t.is(parseSnapshot(invalid), undefined)
})

const row = { id: 1, rank: 1, active: true, title: 'first', updatedAt: 10 }

const page = (data: Row[]) => ({ data, total: data.length, limit: 100, skip: 0 })

/** One list over a service whose answers and events the test writes by hand. */
async function listOf(answer: () => unknown) {
  const clock = new TestClock()
  const emitter = new EventEmitter()
  const queries: unknown[] = []
  const items = {
    find: async (params?: { query?: unknown }) => {
      queries.push(params?.query)
      return answer()
    },
    on: (type: string, fn: (...args: unknown[]) => void) => void emitter.on(type, fn),
    off: (type: string, fn: (...args: unknown[]) => void) => void emitter.off(type, fn),
  }
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter({ service: () => items } as unknown as FeathersClientLike, {
      snapshots: true,
    }),
    clock,
  })
  const list = figbird.query(figbird.q.items.orderBy('rank').all())
  list.subscribe(() => {})
  await clock.advance(100)
  return {
    figbird,
    queries,
    titles: () => (list.getSnapshot().data as readonly Row[] | null)?.map(item => item.title),
    emit: async (type: string, item: unknown, transaction?: unknown) => {
      emitter.emit(type, item, undefined, transaction)
      await clock.advance(5000)
    },
  }
}

test('an event the list already includes does not refetch it, and a newer one does', async t => {
  const { figbird, queries, emit } = await listOf(() => ({
    $snapshot: '105:105:',
    result: page([row]),
  }))
  t.teardown(() => figbird.dispose())
  t.deepEqual((queries[0] as { __meta: unknown }).__meta, { snapshot: true })
  await emit('patched', row, { id: '104', snapshot: '104:105:104' })
  t.is(queries.length, 1)
  await emit('patched', { ...row, title: 'second' }, { id: '105', snapshot: '105:106:105' })
  t.is(queries.length, 2)
})

test('commit order decides which row is newer when timestamps disagree', async t => {
  let answer: unknown = { $snapshot: '100:100:', result: page([row]) }
  const { figbird, titles, emit } = await listOf(() => answer)
  t.teardown(() => figbird.dispose())
  // No later read lands, so only the events can decide.
  answer = new Promise(() => {})
  await emit('patched', { ...row, title: 'late' }, { id: '102', snapshot: '101:103:102' })
  await emit(
    'patched',
    { ...row, title: 'last', updatedAt: 9 },
    { id: '101', snapshot: '101:103:101' },
  )
  t.deepEqual(titles(), ['last'])
})

test('a list leaves its members to the server', async t => {
  let answer: unknown = { $snapshot: '100:100:', result: page([row]) }
  const { figbird, queries, titles, emit } = await listOf(() => answer)
  t.teardown(() => figbird.dispose())
  const added = { ...row, id: 2, rank: 2, title: 'added' }
  answer = { $snapshot: '101:101:', result: page([row, added]) }
  await emit('created', added, { id: '100', snapshot: '100:101:100' })
  t.is(queries.length, 2)
  t.deepEqual(titles(), ['first', 'added'])
})

test('a change delivered after a later removal does not bring the row back', async t => {
  let answer: unknown = { $snapshot: '100:100:', result: page([row]) }
  const { figbird, emit } = await listOf(() => answer)
  t.teardown(() => figbird.dispose())
  const all = figbird.query(figbird.q.items.orderBy('rank').all())
  all.subscribe(() => {})
  answer = { $snapshot: '103:103:', result: page([]) }
  await emit('removed', row, { id: '102', snapshot: '102:103:102' })
  await emit('patched', { ...row, title: 'ghost' }, { id: '101', snapshot: '101:102:101' })
  t.deepEqual(all.getSnapshot().data, [])
})

test('without stamps a list still merges events, as before', async t => {
  const { figbird, queries, titles, emit } = await listOf(() => page([row]))
  t.teardown(() => figbird.dispose())
  await emit('patched', { ...row, title: 'second', updatedAt: 11 })
  t.is(queries.length, 1)
  t.deepEqual(titles(), ['second'])
})

const SEEDS = Number(process.env.FUZZ_RUNS ?? 60)
const BASE = Number(process.env.FUZZ_BASE ?? 1)
test('screens match the server after random transactions', async t => {
  const totals = { plain: 0, stamped: 0, plainRollbacks: 0, stampedRollbacks: 0 }
  const failures: string[] = []
  for (let seed = BASE; seed < BASE + SEEDS; seed++) {
    const plain = await run(seed, false)
    const stamped = await run(seed, true)
    totals.plain += plain.reads
    totals.stamped += stamped.reads
    totals.plainRollbacks += plain.rollbacks
    totals.stampedRollbacks += stamped.rollbacks
    for (const [mode, { problems }] of Object.entries({ plain, stamped }))
      if (problems.length) failures.push(`${mode} seed ${seed}: ${problems.join('; ')}`)
  }
  t.log(totals, {
    plainFailures: failures.filter(f => f.startsWith('plain')).length,
    stampedFailures: failures.filter(f => f.startsWith('stamped')).length,
  })
  t.deepEqual(failures.filter(f => f.startsWith('stamped')).slice(0, 4), [])
})
