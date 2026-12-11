// A randomized harness over the store's internals; its loose types are deliberate.
/* oxlint-disable @typescript-eslint/no-explicit-any */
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
interface Team extends TestItem {
  id: number
  name: string
}
const schema = createSchema({
  services: { people: service<{ item: Person }>(), teams: service<{ item: Team }>() },
  relationships: {
    people: ({ one }) => ({
      team: one({ sourceField: 'teamId', destService: 'teams', destField: 'id' }),
    }),
    teams: ({ many }) => ({
      members: many({ sourceField: 'id', destService: 'people', destField: 'teamId' }),
    }),
  },
})
const { q } = createHooks(schema)
const statuses = ['active', 'archived', 'invited']

type Spec = {
  label: string
  build: () => any
  kind: 'get' | 'find' | 'rel'
  id?: number
  query?: Record<string, unknown>
  all?: boolean
  memberFilter?: Record<string, unknown>
  teamIds?: number[]
}
function specs(): Spec[] {
  const out: Spec[] = []
  const find = (label: string, build: () => any, query: Record<string, unknown>, all: boolean) =>
    out.push({ label, build, kind: 'find', query, all })
  const W = (w: Record<string, unknown>) => q.people.where(w as any)
  find('all', () => q.people.all(), {}, true)
  find('active.all', () => W({ status: 'active' }).all(), { status: 'active' }, true)
  find(
    'active.byName.all',
    () => W({ status: 'active' }).orderBy('name').all(),
    { status: 'active', $sort: { name: 1 } },
    true,
  )
  find(
    'in[a,ar].all',
    () => W({ status: { $in: ['active', 'archived'] } }).all(),
    { status: { $in: ['active', 'archived'] } },
    true,
  )
  find(
    'in[ar,a].byNameDesc.all',
    () =>
      W({ status: { $in: ['archived', 'active'] } })
        .orderBy('name', 'desc')
        .all(),
    { status: { $in: ['archived', 'active'] }, $sort: { name: -1 } },
    true,
  )
  find(
    'in[a].all',
    () => W({ status: { $in: ['active'] } }).all(),
    { status: { $in: ['active'] } },
    true,
  )
  find('in[].all', () => W({ status: { $in: [] } }).all(), { status: { $in: [] } }, true)
  find('team2.all', () => W({ teamId: 2 }).all(), { teamId: 2 }, true)
  find(
    'teamIn[1,2].all',
    () => W({ teamId: { $in: [1, 2] } }).all(),
    { teamId: { $in: [1, 2] } },
    true,
  )
  find(
    'teamIn[2,3].byId.all',
    () =>
      W({ teamId: { $in: [2, 3] } })
        .orderBy('id')
        .all(),
    { teamId: { $in: [2, 3] }, $sort: { id: 1 } },
    true,
  )
  find(
    'active.team2.all',
    () => W({ status: 'active', teamId: 2 }).all(),
    { status: 'active', teamId: 2 },
    true,
  )
  find(
    'active.team2.snapshot',
    () => W({ status: 'active', teamId: 2 }).orderBy('id').all().snapshot(),
    { status: 'active', teamId: 2, $sort: { id: 1 } },
    true,
  )
  find('archived.all', () => W({ status: 'archived' }).all(), { status: 'archived' }, true)
  find(
    'in[a].teamIn[1,2].byId.all',
    () =>
      W({ status: { $in: ['active'] }, teamId: { $in: [1, 2] } })
        .orderBy('id')
        .all(),
    { status: { $in: ['active'] }, teamId: { $in: [1, 2] }, $sort: { id: 1 } },
    true,
  )
  find(
    'active.byNameDesc.limit2',
    () => W({ status: 'active' }).orderBy('name', 'desc').limit(2),
    { status: 'active', $sort: { name: -1 }, $limit: 2 },
    false,
  )
  find(
    'active.byName.limit2.skip1',
    () => W({ status: 'active' }).orderBy('name').limit(2).skip(1),
    { status: 'active', $sort: { name: 1 }, $limit: 2, $skip: 1 },
    false,
  )
  find(
    'team2.byName.limit3',
    () => W({ teamId: 2 }).orderBy('name').limit(3),
    { teamId: 2, $sort: { name: 1 }, $limit: 3 },
    false,
  )
  find(
    'archived.team3.byName.limit1',
    () => W({ status: 'archived', teamId: 3 }).orderBy('name').limit(1),
    { status: 'archived', teamId: 3, $sort: { name: 1 }, $limit: 1 },
    false,
  )
  find(
    'invited.team1.all',
    () => W({ status: 'invited', teamId: 1 }).all(),
    { status: 'invited', teamId: 1 },
    true,
  )
  for (const id of [1, 2, 3, 4, 5, 6])
    out.push({ label: `get${id}`, build: () => q.people.get(id), kind: 'get', id })
  out.push({
    label: 'teams[1,2].members',
    kind: 'rel',
    teamIds: [1, 2],
    memberFilter: {},
    build: () =>
      q.teams
        .where({ id: { $in: [1, 2] } })
        .orderBy('id')
        .all()
        .related('members'),
  })
  out.push({
    label: 'teams[2,3].activeMembers',
    kind: 'rel',
    teamIds: [2, 3],
    memberFilter: { status: 'active' },
    build: () =>
      q.teams
        .where({ id: { $in: [2, 3] } })
        .orderBy('id')
        .all()
        .related('members', (m: any) => m.where({ status: 'active' })),
  })
  out.push({ label: 'get2.team', kind: 'get', id: 2, build: () => q.people.get(2).related('team') })
  return out
}

const SEEDS = Number(process.env.FUZZ_RUNS ?? 20)
const BASE = Number(process.env.FUZZ_BASE ?? 1)
const CHAOS = process.env.FUZZ_CHAOS === '1'
const COOLDOWN = Number(process.env.FUZZ_COOLDOWN ?? 0)
const HIDE = process.env.FUZZ_HIDE === '1'
const CONT = process.env.FUZZ_CONT === '1'
const OPT = process.env.FUZZ_OPT === '1'
const BATCH = Number(process.env.FUZZ_BATCH ?? 0)
const GC = Number(process.env.FUZZ_GC ?? 0)
const RETRY = process.env.FUZZ_RETRY === '1'
const INVAL = process.env.FUZZ_INVAL === '1'
const SLOW = process.env.FUZZ_SLOW === '1'
const NOREL = process.env.FUZZ_NOREL === '1'
const ROOTONLY = process.env.FUZZ_ROOTONLY === '1'

for (let seed = BASE; seed < BASE + SEEDS; seed++) {
  test(`fuzz3 seed ${seed}`, async t => {
    const rng = createRng(seed)
    const data: Record<number, Person> = {}
    let nextId = 1
    let nameSeq = 0
    const newName = () => `n${String(rng.int(1000)).padStart(3, '0')}-${nameSeq++}`
    const newPerson = (): Person => ({
      id: nextId++,
      name: newName(),
      status: rng.pick(statuses),
      teamId: 1 + rng.int(3),
    })
    for (let i = 0; i < 6; i++) {
      const p = newPerson()
      data[p.id] = p
    }
    const feathers = mockFeathers(
      {
        people: { data },
        teams: {
          data: { 1: { id: 1, name: 'T1' }, 2: { id: 2, name: 'T2' }, 3: { id: 3, name: 'T3' } },
        },
      },
      { queryAwareFind: true },
    )
    const io = new EventEmitter()
    ;(feathers as unknown as { io: EventEmitter }).io = io
    let hidden = false
    const visListeners = new Set<() => void>()
    let missed = false
    const figbird = new Figbird({
      schema,
      adapter: new FeathersAdapter(feathers),
      eventBatchInterval: BATCH,
      reconcileCooldown: COOLDOWN,
      reconnectJitter: 0,
      retry: RETRY ? 2 : false,
      retryDelay: 4,
      ...(GC ? { gcTime: GC } : {}),
      visibility: {
        isHidden: () => hidden,
        onChange: (fn: () => void) => {
          visListeners.add(fn)
          return () => visListeners.delete(fn)
        },
      },
      ...(CONT
        ? {
            continuity: {
              missedEventsOnReconnect: () => {
                const m = missed
                return rng.bool() ? m : Promise.resolve(m)
              },
              onMissedEvents: () => () => {},
            },
          }
        : {}),
    } as any)
    const trace: string[] = []
    const T0 = Date.now()
    if (process.env.FUZZ_DEBUG)
      figbird.events.subscribe((e: any) => {
        if (e.kind === 'fetch:start' || e.kind === 'fetch:end' || e.kind === 'fetch:error')
          trace.push(
            `${Date.now() - T0} ${e.kind} ${e.method} ${JSON.stringify(e.params?.query ?? e.resourceId ?? '')} ${e.reason ?? ''} n=${e.itemCount ?? ''}`,
          )
        else if (e.kind === 'reconcile:decision')
          trace.push(`${Date.now() - T0} decision ${e.decision} ${e.queryId}`)
        else if (e.kind === 'realtime')
          trace.push(`${Date.now() - T0} realtime ${e.type} ${JSON.stringify(e.item?.id)}`)
      })
    t.teardown(() => figbird.dispose())
    const setHidden = (v: boolean) => {
      hidden = v
      for (const fn of visListeners) fn()
    }
    const people = feathers.service('people')
    let failBudget = 0
    let dirty = false
    const find = people.find.bind(people)
    const get = people.get.bind(people)
    const patch = people.patch.bind(people)
    const isList = (params: any) => params?.query?.$limit === undefined
    let failLists = 0
    let inflight = 0
    const track =
      <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        inflight++
        try {
          return await fn(...args)
        } finally {
          inflight--
        }
      }
    people.find = async (params: any) => {
      if (CHAOS && failBudget > 0 && rng.bool(0.5)) {
        failBudget--
        dirty = true
        throw new Error('offline')
      }
      if (CHAOS && failLists > 0 && isList(params) && rng.bool(0.7)) {
        failLists--
        dirty = true
        await new Promise(r => setTimeout(r, rng.int(8)))
        throw new Error('offline')
      }
      const tag = JSON.stringify(params?.query ?? {})
      trace.push(`${Date.now() - T0} find> ${tag}`)
      const result = await find(params)
      const d = SLOW ? (isList(params) ? 4 + rng.int(22) : rng.int(5)) : CHAOS ? rng.int(6) : 0
      if (d) await new Promise(resolve => setTimeout(resolve, d))
      trace.push(
        `${Date.now() - T0} find< ${tag} ${JSON.stringify((result as any).data?.map((r: any) => r.id) ?? (result as any).map?.((r: any) => r.id))}`,
      )
      return result
    }
    people.get = async (id: any, params: any) => {
      if (CHAOS && failBudget > 0 && rng.bool(0.5)) {
        failBudget--
        dirty = true
        throw new Error('offline')
      }
      const result = await get(id, params)
      const d = SLOW || CHAOS ? rng.int(4) : 0
      if (d) await new Promise(resolve => setTimeout(resolve, d))
      return result
    }
    people.find = track(people.find.bind(people)) as any
    people.get = track(people.get.bind(people)) as any
    let rejectPatch = false
    people.patch = (async (id: any, d: any, p: any) => {
      if (rejectPatch) {
        rejectPatch = false
        await new Promise(r => setTimeout(r, 2))
        throw new Error('rejected')
      }
      return patch(id, d, p)
    }) as any
    let rejectCreate = false
    let rejectRemove = false
    const create0 = people.create.bind(people)
    const remove0 = people.remove.bind(people)
    people.create = (async (d: any, p: any) => {
      if (rejectCreate) {
        rejectCreate = false
        await new Promise(r => setTimeout(r, 2))
        throw new Error('rejected')
      }
      return create0(d, p)
    }) as any
    people.remove = (async (id: any, p: any) => {
      if (rejectRemove) {
        rejectRemove = false
        await new Promise(r => setTimeout(r, 2))
        throw new Error('rejected')
      }
      return remove0(id, p)
    }) as any
    const POOL = process.env.FUZZ_POOL ? new RegExp(process.env.FUZZ_POOL) : null
    const pool = specs()
      .filter(s => !(POOL && !POOL.test(s.label)))
      .filter(
        s =>
          !(NOREL && (s.kind === 'rel' || s.label.endsWith('.team'))) &&
          !(ROOTONLY && s.all && s.label !== 'all'),
      )
    const mounted = new Map<number, { ref: any; unsub: () => void }>()
    const log: string[] = []
    const ids = () => Object.keys(people.data).map(Number)
    const quiet = Math.max(3, COOLDOWN + BATCH + 4)
    const settle = async () => {
      for (let round = 0; round < 300; round++) {
        await waitForEmissions()
        if (BATCH) await new Promise(r => setTimeout(r, BATCH + 3))
        await new Promise(resolve => setTimeout(resolve, quiet))
        const busy = () =>
          inflight > 0 ||
          [...mounted.values()].some(({ ref }) => {
            const s = ref.getSnapshot()
            return s.isFetching || s.status === 'loading'
          })
        if (!busy() && !globalThis.__pendingEmissions?.size) {
          await new Promise(resolve => setTimeout(resolve, quiet))
          if (!busy()) return
        }
      }
      throw new Error('did not settle: ' + log.join(' | '))
    }
    const strip = (rows: any[]) => rows
    const origPush = log.push.bind(log)
    log.push = (...a: string[]) => {
      for (const x of a) trace.push(`${Date.now() - T0} STEP ${x}`)
      return origPush(...a)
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
        if (spec.label.endsWith('.snapshot')) continue
        if (spec.kind === 'get') {
          const expected = people.data[spec.id!]
          if (!expected) {
            if (snap.status === 'success' && snap.error == null)
              t.fail(`get of missing row shows data: ${ctx}`)
            continue
          }
          const { team, ...row } = (snap.data ?? {}) as any
          t.deepEqual(row, expected, ctx)
          if (spec.label.endsWith('.team'))
            t.is(team?.id, (expected as Person).teamId, 'team ' + ctx)
          continue
        }
        if (snap.status !== 'success') {
          t.fail(`not success (${snap.status}) ${String(snap.error)}: ${ctx}`)
          continue
        }
        if (spec.kind === 'rel') {
          const actual = (snap.data as any[]).map(team => [
            team.id,
            [...team.members].sort((a: Person, b: Person) => a.id - b.id),
          ])
          const expected = spec.teamIds!.map(id => [
            id,
            rows
              .filter(r => r.teamId === id && matchesQuery(r, spec.memberFilter!))
              .sort((a, b) => a.id - b.id),
          ])
          t.deepEqual(actual, expected, ctx)
          continue
        }
        const query = spec.query!
        let expected = sortRows(
          rows.filter(r => matchesQuery(r, query)),
          query.$sort as any,
        )
        const total = expected.length
        if (!spec.all) {
          const skip = (query.$skip as number) ?? 0
          expected = expected.slice(skip, skip + (query.$limit as number))
        }
        let actual = strip(snap.data as Person[])
        if (!query.$sort) {
          actual = [...actual].sort((a, b) => a.id - b.id)
          expected = [...expected].sort((a, b) => a.id - b.id)
        }
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          console.log('FAIL ' + spec.label + '\n' + trace.slice(-90).join('\n'))
          for (const [i, m] of mounted)
            console.log(
              pool[i]!.label,
              JSON.stringify(
                (m.ref.getSnapshot().data as any)?.map?.((r: any) => r.id) ??
                  (m.ref.getSnapshot().data as any)?.id,
              ),
              m.ref.details?.().queryId,
            )
        }
        t.deepEqual(actual, expected, ctx)
        const meta = (snap as any).meta
        if (typeof meta?.total === 'number') t.is(meta.total, total, 'total ' + ctx)
      }
    }
    const randomChange = () =>
      rng.bool()
        ? { status: rng.pick(statuses) }
        : rng.bool()
          ? { teamId: 1 + rng.int(3) }
          : { name: newName() }

    for (let step = 0; step < 45; step++) {
      const r = rng.int(100)
      if (r < 26) {
        const index = rng.int(pool.length)
        if (!mounted.has(index)) {
          const ref = figbird.query(pool[index]!.build())
          mounted.set(index, { ref, unsub: ref.subscribe(() => {}) })
          log.push(`mount ${pool[index]!.label}`)
        }
      } else if (r < 36) {
        const keys = [...mounted.keys()]
        if (keys.length) {
          const index = rng.pick(keys)
          mounted.get(index)!.unsub()
          mounted.delete(index)
          log.push(`unmount ${pool[index]!.label}`)
        }
      } else if (r < 52) {
        const list = ids()
        if (list.length) {
          const id = rng.pick(list)
          const change = randomChange()
          if (OPT && rng.bool(0.6)) {
            const fail = rng.bool(0.4)
            rejectPatch = fail
            log.push(`m.patch ${id} ${JSON.stringify(change)}${fail ? ' REJECT' : ''}`)
            await (figbird as any).m.people.patch(id, change).catch(() => {})
            rejectPatch = false
          } else {
            log.push(`patch ${id} ${JSON.stringify(change)}`)
            await patch(id, change)
          }
          await waitForEmissions()
          if (BATCH) await new Promise(r => setTimeout(r, BATCH + 3))
        }
      } else if (r < 59) {
        const p = newPerson()
        if (process.env.FUZZ_OPT2 && rng.bool(0.6)) {
          const fail = rng.bool(0.4)
          rejectCreate = fail
          log.push(`m.create ${JSON.stringify(p)}${fail ? ' REJECT' : ''}`)
          if (fail) nextId--
          await (figbird as any).m.people.create(p).catch(() => {})
          rejectCreate = false
        } else {
          log.push(`create ${JSON.stringify(p)}`)
          await people.create(p)
        }
        await waitForEmissions()
        if (BATCH) await new Promise(r => setTimeout(r, BATCH + 3))
      } else if (r < 64) {
        const list = ids()
        if (list.length > 2) {
          const id = rng.pick(list)
          if (process.env.FUZZ_OPT2 && rng.bool(0.6)) {
            const fail = rng.bool(0.4)
            rejectRemove = fail
            log.push(`m.remove ${id}${fail ? ' REJECT' : ''}`)
            await (figbird as any).m.people.remove(id).catch(() => {})
            rejectRemove = false
          } else {
            log.push(`remove ${id}`)
            await people.remove(id)
          }
          await waitForEmissions()
        }
      } else if (r < 84) {
        const n = 1 + rng.int(3)
        for (let i = 0; i < n; i++) {
          const list = ids()
          const kind = rng.int(10)
          if (process.env.FUZZ_NOSILENT) {
            // no silent change: only the reconnect / refetch below
          } else if (kind < 6 && list.length) {
            const id = rng.pick(list)
            const change = randomChange()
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
        missed = true
        if (CHAOS && rng.bool(0.3)) {
          failBudget = 1 + rng.int(3)
          log.push(`fail<=${failBudget}`)
        }
        const twice = rng.bool(0.3)
        for (let k = 0; k < (twice ? 2 : 1); k++) {
          if (k) await new Promise(r => setTimeout(r, rng.int(12)))
          if (rng.bool()) {
            log.push('reconnect')
            io.emit('reconnect')
          } else {
            log.push('refetch(people)')
            figbird.refetch('people')
          }
        }
      } else if (r < 90) {
        const keys = [...mounted.keys()]
        if (keys.length) {
          const index = rng.pick(keys)
          log.push(`refetch ${pool[index]!.label}`)
          mounted.get(index)!.ref.refetch()
        }
      } else if (r < 93) {
        log.push('reconnect')
        io.emit('reconnect')
      } else if (r < 96 && INVAL) {
        const list = ids()
        if (list.length) {
          const id = rng.pick(list)
          const change = randomChange()
          people.data[id] = { ...(people.data[id] as Person), ...change, updatedAt: Date.now() }
          log.push(`idonly patch ${id} ${JSON.stringify(change)}`)
          people.emit('patched', { id })
        }
      } else if (HIDE) {
        setHidden(!hidden)
        log.push(hidden ? 'hide' : 'show')
      }
      if (CHAOS && rng.bool(0.1)) {
        failBudget = 1 + rng.int(3)
        log.push(`fail<=${failBudget}`)
      }
      if (CHAOS && SLOW && rng.bool(0.1)) {
        failLists = 1 + rng.int(2)
        log.push(`failLists<=${failLists}`)
      }
      if (SLOW && rng.bool(0.5)) await new Promise(r => setTimeout(r, rng.int(14)))
      if (rng.bool(0.65)) {
        if (hidden) {
          setHidden(false)
          log.push('show')
        }
        await settle()
        if (dirty || failBudget > 0 || failLists > 0) {
          failLists = 0
          failBudget = 0
          dirty = false
          missed = true
          log.push('heal-reconnect')
          io.emit('reconnect')
          await settle()
        }
        check()
        log.push('✓')
        missed = false
      }
    }
    if (hidden) setHidden(false)
    await settle()
    if (process.env.FUZZ_TRACEFILE)
      (await import('node:fs')).writeFileSync(
        process.env.FUZZ_TRACEFILE + '.' + seed + '.' + process.pid,
        trace.join('\n'),
      )
    failBudget = 0
    failLists = 0
    if (dirty) {
      missed = true
      io.emit('reconnect')
      await settle()
    }
    check()
  })
}
