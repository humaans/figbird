import test from 'ava'
import { EventEmitter } from 'node:events'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib'
import { createRng } from './fuzz-prng.js'
import { matchesQuery, mockFeathers, sortRows, waitForEmissions, type TestItem } from './helpers'

interface Person extends TestItem {
  id: number
  name: string
  status: string
  teamId: number
}
const schema = createSchema({ services: { people: service<{ item: Person }>() } })
const { q } = createHooks(schema)

const statuses = ['active', 'archived', 'invited']

type Spec = {
  label: string
  build: () => unknown
  kind: 'get' | 'find'
  id?: number
  query?: Record<string, unknown>
  all?: boolean
}
function specs(): Spec[] {
  const out: Spec[] = []
  const find = (
    label: string,
    build: () => unknown,
    query: Record<string, unknown>,
    all: boolean,
  ) => out.push({ label, build, kind: 'find', query, all })
  find('all', () => q.people.all(), {}, true)
  find('active.all', () => q.people.where({ status: 'active' }).all(), { status: 'active' }, true)
  find(
    'active.byName.all',
    () => q.people.where({ status: 'active' }).orderBy('name').all(),
    { status: 'active', $sort: { name: 1 } },
    true,
  )
  find(
    'in[a,ar].all',
    () => q.people.where({ status: { $in: ['active', 'archived'] } }).all(),
    { status: { $in: ['active', 'archived'] } },
    true,
  )
  find('team2.all', () => q.people.where({ teamId: 2 }).all(), { teamId: 2 }, true)
  find(
    'active.team2.all',
    () => q.people.where({ status: 'active', teamId: 2 }).all(),
    { status: 'active', teamId: 2 },
    true,
  )
  find(
    'archived.all',
    () => q.people.where({ status: 'archived' }).all(),
    { status: 'archived' },
    true,
  )
  find(
    'in[a].teamIn[1,2].byId.all',
    () =>
      q.people
        .where({ status: { $in: ['active'] }, teamId: { $in: [1, 2] } })
        .orderBy('id')
        .all(),
    { status: { $in: ['active'] }, teamId: { $in: [1, 2] }, $sort: { id: 1 } },
    true,
  )
  find(
    'active.byNameDesc.limit2',
    () => q.people.where({ status: 'active' }).orderBy('name', 'desc').limit(2),
    { status: 'active', $sort: { name: -1 }, $limit: 2 },
    false,
  )
  find(
    'active.byName.limit2.skip1',
    () => q.people.where({ status: 'active' }).orderBy('name').limit(2).skip(1),
    { status: 'active', $sort: { name: 1 }, $limit: 2, $skip: 1 },
    false,
  )
  find(
    'team2.byName.limit3',
    () => q.people.where({ teamId: 2 }).orderBy('name').limit(3),
    { teamId: 2, $sort: { name: 1 }, $limit: 3 },
    false,
  )
  find(
    'invited.team1.all',
    () => q.people.where({ status: 'invited', teamId: 1 }).all(),
    { status: 'invited', teamId: 1 },
    true,
  )
  for (const id of [1, 2, 3, 4, 5])
    out.push({ label: `get${id}`, build: () => q.people.get(id), kind: 'get', id })
  return out
}

const SEEDS = Number(process.env.FUZZ_RUNS ?? 40)
const BASE = Number(process.env.FUZZ_BASE ?? 1)
const NO_UNFILTERED = process.env.FUZZ_NO_ROOT === '1'

for (let seed = BASE; seed < BASE + SEEDS; seed++) {
  test(`reads answered from filtered .all() lists match the server (seed ${seed})`, async t => {
    const rng = createRng(seed)
    const data: Record<number, Person> = {}
    let nextId = 1
    let nameSeq = 0
    const newPerson = (): Person => ({
      id: nextId++,
      name: `n${String(rng.int(1000)).padStart(3, '0')}-${nameSeq++}`,
      status: rng.pick(statuses),
      teamId: 1 + rng.int(3),
    })
    for (let i = 0; i < 6; i++) {
      const p = newPerson()
      data[p.id] = p
    }
    const feathers = mockFeathers({ people: { data } }, { queryAwareFind: true })
    const io = new EventEmitter()
    ;(feathers as unknown as { io: EventEmitter }).io = io
    const figbird = new Figbird({
      schema,
      adapter: new FeathersAdapter(feathers),
      eventBatchInterval: 0,
      reconcileCooldown: 0,
      reconnectJitter: 0,
      retry: false,
    })
    t.teardown(() => figbird.dispose())
    const people = feathers.service('people')
    const CHAOS = process.env.FUZZ_CHAOS === '1'
    let failBudget = 0
    let dirty = false
    if (CHAOS) {
      const find = people.find.bind(people)
      const get = people.get.bind(people)
      people.find = async (params: Parameters<typeof find>[0]) => {
        if (failBudget > 0 && rng.bool(0.5)) {
          failBudget--
          dirty = true
          throw new Error('offline')
        }
        const d = rng.int(6)
        if (d) await new Promise(resolve => setTimeout(resolve, d))
        return find(params)
      }
      people.get = async (id: Parameters<typeof get>[0], params: Parameters<typeof get>[1]) => {
        if (failBudget > 0 && rng.bool(0.5)) {
          failBudget--
          dirty = true
          throw new Error('offline')
        }
        return get(id, params)
      }
    }
    // A read waiting for a list in flight shows no fetch of its own: settle on requests.
    let inflight = 0
    for (const method of ['find', 'get'] as const) {
      const call = people[method].bind(people) as (...args: unknown[]) => Promise<unknown>
      ;(people as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => {
        inflight++
        try {
          return await call(...args)
        } finally {
          inflight--
        }
      }
    }
    const pool = specs().filter(s => !(NO_UNFILTERED && s.label === 'all'))
    const mounted = new Map<number, { ref: ReturnType<typeof figbird.query>; unsub: () => void }>()
    const log: string[] = []

    const ids = () => Object.keys(people.data).map(Number)
    const settle = async () => {
      for (let round = 0; round < 200; round++) {
        await waitForEmissions()
        await new Promise(resolve => setTimeout(resolve, 3))
        let busy = inflight > 0
        for (const { ref } of mounted.values()) {
          const s = ref.getSnapshot()
          if (s.isFetching || s.status === 'loading') busy = true
        }
        if (!busy && !globalThis.__pendingEmissions?.size) {
          await new Promise(resolve => setTimeout(resolve, 3))
          let again = false
          for (const { ref } of mounted.values()) if (ref.getSnapshot().isFetching) again = true
          if (!again) return
        }
      }
      throw new Error('did not settle: ' + log.join(' | '))
    }
    const check = () => {
      // A list and its coverage record must hold the same rows whenever both are settled.
      const broken = figbird.queryStore.checkCoverage()
      if (broken.length > 0) t.fail(`coverage: ${broken.join('; ')} after: ${log.join(' | ')}`)
      const rows = Object.values(people.data).filter(Boolean) as Person[]
      for (const [index, { ref }] of mounted) {
        const spec = pool[index]!
        const snap = ref.getSnapshot()
        const ctx = `seed ${seed} ${spec.label} after: ${log.join(' | ')}`
        if (spec.kind === 'get') {
          const expected = people.data[spec.id!]
          if (!expected) {
            // the server would error; the cache must not show a row as current without error
            if (snap.status === 'success' && snap.error == null)
              t.fail(`get of missing row shows data: ${ctx}`)
            continue
          }
          t.deepEqual(snap.data, expected, ctx)
          continue
        }
        const query = spec.query!
        let expected = sortRows(
          rows.filter(r => matchesQuery(r, query)),
          query.$sort as Parameters<typeof sortRows>[1],
        )
        const total = expected.length
        if (!spec.all) {
          const skip = (query.$skip as number) ?? 0
          expected = expected.slice(skip, skip + (query.$limit as number))
        }
        if (snap.status !== 'success') {
          t.fail(`not success (${snap.status}): ${ctx}`)
          continue
        }
        let actual = snap.data as Person[]
        if (!query.$sort) {
          actual = [...actual].sort((a, b) => a.id - b.id)
          expected = [...expected].sort((a, b) => a.id - b.id)
        }
        t.deepEqual(actual, expected, ctx)
        const meta = (snap as { meta?: { total?: unknown } }).meta
        if (typeof meta?.total === 'number') t.is(meta.total, total, 'total ' + ctx)
      }
    }

    const steps = 40
    for (let step = 0; step < steps; step++) {
      const r = rng.int(100)
      if (r < 28) {
        const index = rng.int(pool.length)
        if (!mounted.has(index)) {
          const ref = figbird.query(pool[index]!.build() as Parameters<typeof figbird.query>[0])
          mounted.set(index, { ref, unsub: ref.subscribe(() => {}) })
          log.push(`mount ${pool[index]!.label}`)
        }
      } else if (r < 38) {
        const keys = [...mounted.keys()]
        if (keys.length) {
          const index = rng.pick(keys)
          mounted.get(index)!.unsub()
          mounted.delete(index)
          log.push(`unmount ${pool[index]!.label}`)
        }
      } else if (r < 55) {
        const list = ids()
        if (list.length) {
          const id = rng.pick(list)
          const change = rng.bool()
            ? { status: rng.pick(statuses) }
            : rng.bool()
              ? { teamId: 1 + rng.int(3) }
              : { name: `n${String(rng.int(1000)).padStart(3, '0')}-${nameSeq++}` }
          log.push(`patch ${id} ${JSON.stringify(change)}`)
          await people.patch(id, change)
          await waitForEmissions()
        }
      } else if (r < 62) {
        const p = newPerson()
        log.push(`create ${JSON.stringify(p)}`)
        await people.create(p)
        await waitForEmissions()
      } else if (r < 67) {
        const list = ids()
        if (list.length > 2) {
          const id = rng.pick(list)
          log.push(`remove ${id}`)
          await people.remove(id)
          await waitForEmissions()
        }
      } else if (r < 85) {
        // silent change(s), then a global refetch or a reconnect
        const n = 1 + rng.int(3)
        for (let i = 0; i < n; i++) {
          const list = ids()
          const kind = rng.int(10)
          if (kind < 6 && list.length) {
            const id = rng.pick(list)
            const change = rng.bool()
              ? { status: rng.pick(statuses) }
              : rng.bool()
                ? { teamId: 1 + rng.int(3) }
                : { name: `n${String(rng.int(1000)).padStart(3, '0')}-${nameSeq++}` }
            people.data[id] = { ...(people.data[id] as Person), ...change, updatedAt: Date.now() }
            log.push(`silent patch ${id} ${JSON.stringify(change)}`)
          } else if (kind < 8) {
            const p = newPerson()
            people.data[p.id] = { ...p, updatedAt: Date.now() }
            log.push(`silent create ${p.id}`)
          } else if (list.length > 2) {
            const id = rng.pick(list)
            delete people.data[id]
            log.push(`silent remove ${id}`)
          }
        }
        if (rng.bool()) {
          log.push('reconnect')
          io.emit('reconnect')
        } else {
          log.push('refetch(people)')
          figbird.refetch('people')
        }
      } else if (r < 92) {
        const keys = [...mounted.keys()]
        if (keys.length) {
          const index = rng.pick(keys)
          log.push(`refetch ${pool[index]!.label}`)
          mounted.get(index)!.ref.refetch()
        }
      } else {
        log.push('reconnect')
        io.emit('reconnect')
      }
      if (CHAOS && rng.bool(0.12)) {
        failBudget = 1 + rng.int(3)
        log.push(`fail<=${failBudget}`)
      }
      if (rng.bool(0.7)) {
        await settle()
        if (dirty || failBudget > 0) {
          // Failures leave queries owing a reconcile: a clean reconnect must heal all.
          failBudget = 0
          dirty = false
          log.push('heal-reconnect')
          io.emit('reconnect')
          await settle()
        }
        check()
        log.push('✓')
      }
    }
    await settle()
    failBudget = 0
    log.push('final-reconnect?')
    if (dirty) {
      io.emit('reconnect')
      await settle()
    }
    check()
  })
}
