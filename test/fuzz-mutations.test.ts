import test from 'ava'
import {
  createSchema,
  FeathersAdapter,
  Figbird,
  service,
  type AdapterTransactionOperation,
  type FeathersClient,
  type FeathersParams,
  type FeathersService,
} from '../lib/index.js'
import { flushTasks, TestClock } from './clock.js'
import { createRng, fuzzSeeds, requestedFuzzSeed, withFuzzTrace } from './fuzz-prng.js'

interface Note {
  id: number
  text: string
  rank: number
  tag: 'x' | 'y'
  updatedAt: number
}

const schema = createSchema({
  services: {
    notes: service<{ item: Note }>(),
  },
})

interface PendingRpc {
  label: string
  /** Apply on server and resolve (or reject if fail=true). */
  complete(fail?: boolean): void
}

function createFuzzMutationEnv(initialNotes: Note[]) {
  const clock = new TestClock()
  const server = new Map<number, Note>(initialNotes.map(n => [n.id, { ...n }]))
  const listeners = new Map<string, Set<(item: unknown) => void>>()
  const pendingRpcs: PendingRpc[] = []
  const pendingEchoes: Array<{ label: string; fire(): void }> = []
  let stagedTxEchoes: Array<{ event: string; item: Note; label: string }> | null = null
  let atomicRollbacks = 0
  let rev = 10

  const emit = (event: string, item: Note) => {
    for (const listener of listeners.get(event) ?? []) listener({ ...item })
  }

  const enqueueEcho = (
    event: string,
    item: Note,
    label: string,
    rng: ReturnType<typeof createRng>,
  ) => {
    const copy = { ...item }
    // Buffer echoes during an atomic transaction so a mid-transaction rollback never
    // leaks realtime events for operations the server undid.
    if (stagedTxEchoes !== null) {
      stagedTxEchoes.push({ event, item: copy, label })
      return
    }
    // Keep server socket events FIFO ordered (never delivering an older patch after a
    // newer remove on the same socket), while still racing before or after RPC acks.
    if (pendingEchoes.length === 0 && rng.bool(0.35)) {
      emit(event, copy)
    } else {
      pendingEchoes.push({ label: `echo:${label}`, fire: () => emit(event, copy) })
    }
  }

  const applyCreate = (payload: Partial<Note>, rng: ReturnType<typeof createRng>): Note => {
    const id = payload.id ?? ++rev + 1000
    if (server.has(id)) throw new Error(`duplicate id ${id}`)
    const item: Note = {
      id,
      text: payload.text ?? `n-${id}`,
      rank: payload.rank ?? id,
      tag: payload.tag ?? 'x',
      updatedAt: ++rev,
    }
    server.set(id, item)
    enqueueEcho('created', item, `create(${id})`, rng)
    return { ...item }
  }

  const applyPatch = (
    id: number,
    patch: Partial<Note>,
    rng: ReturnType<typeof createRng>,
  ): Note => {
    const existing = server.get(id)
    if (!existing) throw new Error(`not found ${id}`)
    const next: Note = { ...existing, ...patch, id, updatedAt: ++rev }
    server.set(id, next)
    enqueueEcho('patched', next, `patch(${id})`, rng)
    return { ...next }
  }

  const applyUpdate = (id: number, data: Note, rng: ReturnType<typeof createRng>): Note => {
    if (!server.has(id)) throw new Error(`not found ${id}`)
    const next: Note = { ...data, id, updatedAt: ++rev }
    server.set(id, next)
    enqueueEcho('updated', next, `update(${id})`, rng)
    return { ...next }
  }

  const applyRemove = (id: number, rng: ReturnType<typeof createRng>): Note => {
    const existing = server.get(id)
    if (!existing) throw new Error(`not found ${id}`)
    server.delete(id)
    enqueueEcho('removed', existing, `remove(${id})`, rng)
    return { ...existing }
  }

  let currentRng = createRng(1)

  const notesService = {
    async find(params: FeathersParams = {}) {
      const query = (params.query ?? {}) as Record<string, unknown>
      let list = [...server.values()]
      if (query.tag !== undefined) list = list.filter(n => n.tag === query.tag)
      if (query.$sort && typeof query.$sort === 'object') {
        list.sort((a, b) => a.rank - b.rank || a.id - b.id)
      }
      const total = list.length
      const skip = typeof query.$skip === 'number' ? query.$skip : 0
      const limit = typeof query.$limit === 'number' ? query.$limit : list.length
      const data = list.slice(skip, skip + limit).map(n => ({ ...n }))
      return { data, total, limit, skip }
    },
    async get(id: number | string) {
      const item = server.get(Number(id))
      if (!item) throw new Error(`not found ${id}`)
      return { ...item }
    },
    create(payload: Partial<Note>) {
      const rng = currentRng
      return new Promise<Note>((resolve, reject) => {
        pendingRpcs.push({
          label: `create(${payload.id ?? 'auto'})`,
          complete(fail = false) {
            if (fail) {
              reject(new Error('create rejected'))
              return
            }
            try {
              resolve(applyCreate(payload, rng))
            } catch (error) {
              reject(error)
            }
          },
        })
      })
    },
    patch(id: number | string, patch: Partial<Note>) {
      const rng = currentRng
      return new Promise<Note>((resolve, reject) => {
        pendingRpcs.push({
          label: `patch(${id})`,
          complete(fail = false) {
            if (fail) {
              reject(new Error('patch rejected'))
              return
            }
            try {
              resolve(applyPatch(Number(id), patch, rng))
            } catch (error) {
              reject(error)
            }
          },
        })
      })
    },
    update(id: number | string, data: Note) {
      const rng = currentRng
      return new Promise<Note>((resolve, reject) => {
        pendingRpcs.push({
          label: `update(${id})`,
          complete(fail = false) {
            if (fail) {
              reject(new Error('update rejected'))
              return
            }
            try {
              resolve(applyUpdate(Number(id), data, rng))
            } catch (error) {
              reject(error)
            }
          },
        })
      })
    },
    remove(id: number | string) {
      const rng = currentRng
      return new Promise<Note>((resolve, reject) => {
        pendingRpcs.push({
          label: `remove(${id})`,
          complete(fail = false) {
            if (fail) {
              reject(new Error('remove rejected'))
              return
            }
            try {
              resolve(applyRemove(Number(id), rng))
            } catch (error) {
              reject(error)
            }
          },
        })
      })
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
    service: () => notesService as unknown as FeathersService,
  }

  const adapter = new FeathersAdapter(feathers)
  adapter.transaction = async (operations: readonly AdapterTransactionOperation[]) => {
    const rng = currentRng
    return new Promise<unknown[]>((resolve, reject) => {
      pendingRpcs.push({
        label: `tx(${operations.length})`,
        complete(fail = false) {
          if (fail) {
            reject(new Error('tx rolled back'))
            return
          }
          // Snapshot server state for atomic rollback on mid-tx error.
          const backup = new Map([...server.entries()].map(([k, v]) => [k, { ...v }]))
          const revBefore = rev
          stagedTxEchoes = []
          try {
            const results: unknown[] = []
            for (const op of operations) {
              if (op.method === 'create') {
                results.push(applyCreate(op.args[0] as Partial<Note>, rng))
              } else if (op.method === 'patch') {
                results.push(applyPatch(Number(op.args[0]), op.args[1] as Partial<Note>, rng))
              } else if (op.method === 'update') {
                results.push(applyUpdate(Number(op.args[0]), op.args[1] as Note, rng))
              } else if (op.method === 'remove') {
                results.push(applyRemove(Number(op.args[0]), rng))
              }
            }
            const committedEchoes = stagedTxEchoes
            stagedTxEchoes = null
            for (const echo of committedEchoes) {
              enqueueEcho(echo.event, echo.item, echo.label, rng)
            }
            resolve(results)
          } catch (error) {
            atomicRollbacks += 1
            stagedTxEchoes = null
            rev = revBefore
            server.clear()
            for (const [k, v] of backup) server.set(k, v)
            reject(error)
          }
        },
      })
    })
  }

  const figbird = new Figbird({
    schema,
    adapter,
    clock,
    retry: false,
    eventBatchInterval: 0,
    reconcileCooldown: 0,
    defaultSort: { rank: 1, id: 1 },
  })

  return {
    figbird,
    clock,
    server,
    pendingRpcs,
    pendingEchoes,
    getAtomicRollbacks: () => atomicRollbacks,
    setRng(rng: ReturnType<typeof createRng>) {
      currentRng = rng
    },
    emitStaleEcho(id: number) {
      const existing = server.get(id)
      if (!existing) return
      emit('patched', { ...existing, text: 'stale-echo', updatedAt: 0 })
    },
  }
}

test('fuzz: optimistic mutations, queues, transactions, and out-of-order echoes converge to server truth', async t => {
  const seeds = fuzzSeeds(201, 228)
  if (seeds.length === 0) {
    t.pass()
    return
  }
  let totalAtomicRollbacks = 0
  for (const seed of seeds) {
    const rng = createRng(seed)
    const initial: Note[] = Array.from({ length: 4 }, (_, i) => ({
      id: i + 1,
      text: `init-${i + 1}`,
      rank: (i + 1) * 2,
      tag: i % 2 === 0 ? 'x' : 'y',
      updatedAt: 1,
    }))
    const env = createFuzzMutationEnv(initial)
    env.setRng(rng)
    const trace: string[] = [`seed=${seed}`]
    let nextClientId = 10

    const queue = env.figbird.createMutationQueue({ schedule: () => ({ wait: 25 }) })
    const allRef = env.figbird.query(
      env.figbird.q.notes.orderBy('rank', 'asc').orderBy('id', 'asc').all(),
    )
    const filteredRef = env.figbird.query(
      env.figbird.q.notes.where({ tag: 'x' }).orderBy('rank', 'asc').orderBy('id', 'asc').all(),
    )
    const topRef = env.figbird.query(
      env.figbird.q.notes.orderBy('rank', 'asc').orderBy('id', 'asc').limit(3),
    )
    const unsubs = [
      allRef.subscribe(() => {}),
      filteredRef.subscribe(() => {}),
      topRef.subscribe(() => {}),
    ]

    try {
      await withFuzzTrace(trace, async () => {
        await flushTasks()

        const knownIds = () => {
          const ids = new Set<number>([...env.server.keys()])
          for (const item of allRef.getSnapshot().data ?? []) ids.add(item.id)
          return [...ids]
        }

        const steps = 28
        for (let step = 0; step < steps; step++) {
          const action = rng.int(13)
          const ids = knownIds()

          if (action === 0) {
            // Optimistic create with client ID
            const id = nextClientId++
            const note: Note = {
              id,
              text: `c-${id}`,
              rank: rng.int(12),
              tag: rng.bool() ? 'x' : 'y',
              updatedAt: 5,
            }
            trace.push(`create(${id})`)
            env.figbird.m.notes.create(note).catch(() => {})
          } else if (action === 1 && ids.length > 0) {
            // Optimistic patch
            const id = rng.pick(ids)
            const patch = {
              text: `p-${step}`,
              rank: rng.int(12),
              tag: (rng.bool() ? 'x' : 'y') as 'x' | 'y',
            }
            trace.push(`patch(${id})`)
            env.figbird.m.notes.patch(id, patch).catch(() => {})
          } else if (action === 2 && ids.length > 0) {
            // Optimistic remove
            const id = rng.pick(ids)
            trace.push(`remove(${id})`)
            env.figbird.m.notes.remove(id).catch(() => {})
          } else if (action === 3 && ids.length > 0) {
            // Confirmed patch
            const id = rng.pick(ids)
            trace.push(`confirmedPatch(${id})`)
            env.figbird.m.notes.confirmed.patch(id, { text: `cp-${step}` }).catch(() => {})
          } else if (action === 4 && ids.length > 0) {
            // Debounced MutationQueue patch (coalescing)
            const id = rng.pick(ids)
            trace.push(`queuePatch(${id})`)
            queue.m.notes.patch(id, { text: `q-${step}` }).catch(() => {})
          } else if (action === 5 && ids.length >= 2) {
            // Atomic transaction across 2 random distinct records (25% target a missing second id
            // to exercise mid-transaction rollback and staged-echo suppression).
            const a = rng.pick(ids)
            const failMidTx = rng.bool(0.25)
            const b = failMidTx ? 999_999 : rng.pick(ids.filter(id => id !== a))
            trace.push(`tx(${a},${b})`)
            env.figbird
              .transaction(({ m }) => {
                m.notes.patch(a, { text: `tx-${step}-a`, rank: rng.int(12) })
                m.notes.patch(b, { text: `tx-${step}-b`, tag: rng.bool() ? 'x' : 'y' })
              })
              .catch(() => {})
          } else if (action === 6 && ids.length > 0) {
            // Optimistic full-record update
            const id = rng.pick(ids)
            const next: Note = {
              id,
              text: `u-${step}`,
              rank: rng.int(12),
              tag: rng.bool() ? 'x' : 'y',
              updatedAt: 5,
            }
            trace.push(`update(${id})`)
            env.figbird.m.notes.update(id, next).catch(() => {})
          } else if (action <= 9 && env.pendingRpcs.length > 0) {
            // Complete a random pending RPC (with 25% server failure rate)
            const idx = rng.int(env.pendingRpcs.length)
            const rpc = env.pendingRpcs.splice(idx, 1)[0]!
            const fail = rng.bool(0.25)
            trace.push(`rpc:${rpc.label}:${fail ? 'fail' : 'ok'}`)
            rpc.complete(fail)
          } else if (action === 10 && env.pendingEchoes.length > 0) {
            // Deliver the next FIFO realtime echo from the server socket
            const echo = env.pendingEchoes.shift()!
            trace.push(echo.label)
            echo.fire()
          } else if (action === 11 && env.server.size > 0) {
            // Emit a stale older realtime echo (must be ignored)
            const id = rng.pick([...env.server.keys()])
            trace.push(`staleEcho(${id})`)
            env.emitStaleEcho(id)
          } else {
            trace.push('advance(30)')
            await env.clock.advance(30)
          }
          await flushTasks()
        }

        // Drain queues, pending RPCs, echoes, and any paused queue error.
        for (let guard = 0; guard < 150; guard++) {
          await env.clock.advance(30)
          if (queue.getSnapshot().status === 'failed') {
            queue.discard()
            await flushTasks()
          }
          if (env.pendingRpcs.length === 0 && env.pendingEchoes.length === 0) {
            if (env.figbird.mutating.getSnapshot().length === 0) break
          }
          while (env.pendingRpcs.length > 0) {
            env.pendingRpcs.shift()!.complete(false)
            await flushTasks()
          }
          while (env.pendingEchoes.length > 0) {
            env.pendingEchoes.shift()!.fire()
            await flushTasks()
          }
        }
        await env.clock.advance(50)

        const ctx = trace.join(' -> ')
        t.is(env.pendingRpcs.length, 0, `pending RPCs did not drain: ${ctx}`)
        t.is(env.pendingEchoes.length, 0, `pending echoes did not drain: ${ctx}`)
        t.is(env.figbird.mutating.getSnapshot().length, 0, `mutating count leaked: ${ctx}`)

        const serverSorted = [...env.server.values()].sort((a, b) => a.rank - b.rank || a.id - b.id)
        const serverFiltered = serverSorted.filter(n => n.tag === 'x')
        const serverTop = serverSorted.slice(0, 3)

        const strip = (items: readonly Note[] | null | undefined) =>
          (items ?? []).map(n => ({ id: n.id, text: n.text, rank: n.rank, tag: n.tag }))

        t.deepEqual(strip(allRef.getSnapshot().data), strip(serverSorted), `all() mismatch: ${ctx}`)
        t.deepEqual(
          strip(filteredRef.getSnapshot().data),
          strip(serverFiltered),
          `filtered mismatch: ${ctx}`,
        )
        t.deepEqual(strip(topRef.getSnapshot().data), strip(serverTop), `top(3) mismatch: ${ctx}`)
        // Verify total on windowed query via rootMetadata()
        t.is(topRef.rootMetadata().total, serverSorted.length, `top(3) total mismatch: ${ctx}`)
        totalAtomicRollbacks += env.getAtomicRollbacks()
      })
    } finally {
      queue.detach()
      for (const unsub of unsubs) unsub()
      env.figbird.dispose()
    }
  }
  if (requestedFuzzSeed() === undefined) {
    t.true(
      totalAtomicRollbacks > 0,
      'mutation fuzzer must exercise mid-transaction rollback and echo staging',
    )
  }
})
