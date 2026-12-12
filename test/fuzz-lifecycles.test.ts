import test from 'ava'
import {
  createSchema,
  FeathersAdapter,
  Figbird,
  query,
  service,
  type FeathersClient,
  type FeathersService,
  type PreparedQuery,
} from '../lib/index.js'
import { RENDER_READ_LEASE_MS } from '../lib/core/renderReadLease.js'
import { flushTasks, TestClock } from './clock.js'
import { createRng, fuzzSeeds, requestedFuzzSeed, withFuzzTrace } from './fuzz-prng.js'

interface Job {
  id: number
  rank: number
  status: string
}

const schema = createSchema({
  services: {
    jobs: service<{ item: Job }>().queries({
      summary: query<(id: number) => Promise<{ id: number; ok: boolean }>>(),
    }),
  },
})

interface PendingCall {
  label: string
  resolve(): void
  reject(error: Error): void
}

function createFuzzLifecycleEnv(gcTime: number) {
  const clock = new TestClock()
  const pending: PendingCall[] = []
  let seq = 0
  const rows: Job[] = Array.from({ length: 12 }, (_, i) => ({
    id: i + 1,
    rank: i + 1,
    status: 'ok',
  }))

  const jobService = {
    find(params: { query?: Record<string, unknown> } = {}) {
      const q = params.query ?? {}
      const skip = typeof q.$skip === 'number' ? q.$skip : 0
      const limit = typeof q.$limit === 'number' ? q.$limit : rows.length
      const data = rows.slice(skip, skip + limit).map(r => ({ ...r }))
      const id = ++seq
      return new Promise((resolve, reject) => {
        pending.push({
          label: `find#${id}(skip=${skip},limit=${limit})`,
          resolve: () => resolve({ data, total: rows.length, limit, skip }),
          reject,
        })
      })
    },
    get(id: number | string) {
      const numId = Number(id)
      const callId = ++seq
      return new Promise((resolve, reject) => {
        pending.push({
          label: `get#${callId}(${numId})`,
          resolve: () => resolve({ id: numId, rank: numId, status: 'ok' }),
          reject,
        })
      })
    },
    on() {},
    off() {},
  }

  const feathers: FeathersClient = {
    service: () => jobService as unknown as FeathersService,
  }
  const adapter = new FeathersAdapter(feathers, { batchGets: true })
  adapter.call = (_serviceName, _method, args) => {
    const numId = Number(args[0] ?? 1)
    const callId = ++seq
    return new Promise((resolve, reject) => {
      pending.push({
        label: `call#${callId}(${numId})`,
        resolve: () => resolve({ id: numId, ok: true }),
        reject,
      })
    })
  }

  const figbird = new Figbird({
    schema,
    adapter,
    clock,
    gcTime,
    staleTime: 100,
    retry: false,
    eventBatchInterval: 0,
    reconcileCooldown: 0,
  })

  return { figbird, clock, pending }
}

test.serial(
  'fuzz: interleaved prepare, prefetch, Suspense reads, ErrorBoundary retries, and cleanup across all ref kinds',
  async t => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    t.teardown(() => process.off('unhandledRejection', onUnhandled))

    const seeds = fuzzSeeds(t, 301, 330)
    const refKinds = ['relational', 'custom', 'window'] as const
    const retryOracleHits = { relational: 0, custom: 0, window: 0 }

    for (const seed of seeds) {
      const rng = createRng(seed)
      const kind = refKinds[(seed - 301) % refKinds.length]!
      const gcTime = rng.bool(0.5) ? 0 : 200
      const env = createFuzzLifecycleEnv(gcTime)
      const trace: string[] = [`seed=${seed} kind=${kind} gcTime=${gcTime}`]

      const owners: Array<() => void> = []
      const prepares: PreparedQuery[] = []
      const ranges = [
        { start: 0, end: 4 },
        { start: 4, end: 8 },
      ]

      // Every relational and window ref handed out, so teardown can evict leftover
      // un-adopted reads the way cache pressure would.
      const readRefs = new Set<{ evictAbandonedRead(): boolean }>()
      const track = <R extends { evictAbandonedRead(): boolean }>(ref: R): R => {
        readRefs.add(ref)
        return ref
      }
      const getRelational = () => env.figbird.q.jobs.get(1)
      const relationalRef = () => track(env.figbird.query(getRelational()))
      const getCustom = () => env.figbird.q.jobs.summary(1)
      const getWindowRef = () =>
        track(
          env.figbird.window(env.figbird.q.jobs.orderBy('rank', 'asc'), {
            pageSize: 4,
            preloadPages: 0,
            maxPages: 3,
          }),
        )
      // The same Suspense cold-read surface for every ref kind, so the ErrorBoundary oracle is written once.
      const coldReadHandle = () => {
        if (kind === 'window') {
          const ref = getWindowRef()
          const range = { start: 0, end: 4 }
          return {
            subscribe: () => ref.subscribe(() => {}, { range }),
            status: () => ref.getSnapshot(range).status,
            releaseColdStart: () => ref.releaseColdStart(range),
            retryColdStart: () => ref.retryColdStart(range),
            suspensePromise: () => ref.suspensePromise(range),
          }
        }
        const ref = kind === 'relational' ? relationalRef() : env.figbird.query(getCustom())
        return {
          subscribe: () => ref.subscribe(() => {}),
          status: () => ref.getSnapshot().status,
          releaseColdStart: () => ref.releaseColdStart(true),
          retryColdStart: () => ref.retryColdStart(),
          suspensePromise: () => ref.suspensePromise(),
        }
      }

      try {
        await withFuzzTrace(trace, async () => {
          const steps = 26
          for (let step = 0; step < steps; step++) {
            const action = rng.int(11)
            const staleTime = rng.pick([0, 50, 500, Infinity])

            if (action === 0) {
              // Subscribe owner
              if (kind === 'relational') {
                const unsub = relationalRef().subscribe(() => {}, { staleTime })
                owners.push(unsub)
                trace.push(`sub(st=${staleTime})`)
              } else if (kind === 'custom') {
                const unsub = env.figbird.query(getCustom()).subscribe(() => {}, { staleTime })
                owners.push(unsub)
                trace.push(`sub(st=${staleTime})`)
              } else {
                const range = rng.pick(ranges)
                const unsub = getWindowRef().subscribe(() => {}, { range, staleTime })
                owners.push(unsub)
                trace.push(`sub(${range.start}..${range.end},st=${staleTime})`)
              }
            } else if (action === 1 && owners.length > 0) {
              // Unsubscribe random owner
              const idx = rng.int(owners.length)
              owners.splice(idx, 1)[0]!()
              trace.push('unsub')
            } else if (action === 2 && kind !== 'window') {
              // prepare()
              const prep =
                kind === 'relational'
                  ? env.figbird.prepare(getRelational(), { staleTime })
                  : env.figbird.prepare(getCustom(), { staleTime })
              prepares.push(prep)
              trace.push(`prepare(st=${staleTime})`)
            } else if (action === 3 && prepares.length > 0) {
              // release() a prepare
              const idx = rng.int(prepares.length)
              prepares.splice(idx, 1)[0]!.release()
              trace.push('releasePrepare')
            } else if (action === 4 && kind !== 'window') {
              // prefetch()
              const finiteStale = rng.pick([0, 50, 200])
              if (kind === 'relational')
                env.figbird.prefetch(getRelational(), { staleTime: finiteStale })
              else env.figbird.prefetch(getCustom(), { staleTime: finiteStale })
              trace.push(`prefetch(${finiteStale})`)
            } else if (action === 5) {
              // Simulate Suspense cold read (+ optional observed release or retry)
              if (kind !== 'window') {
                const relational = kind === 'relational' ? relationalRef() : null
                relational?.prepareRead(staleTime)
                const ref = relational ?? env.figbird.query(getCustom())
                if (ref.getSnapshot().status === 'error') {
                  const pendingBefore = env.pending.length
                  if (ref.retryColdStart()) {
                    // A batched get leaves the adapter at the end of this microtask.
                    await Promise.resolve()
                    t.true(
                      env.pending.length > pendingBefore,
                      `${kind} retryColdStart must start a fetch: ${trace.join(' -> ')}`,
                    )
                    ref.suspensePromise().catch(() => {})
                  } else {
                    ref.releaseColdStart(true)
                  }
                  trace.push('coldErrorRetryOrRelease')
                } else {
                  ref.suspensePromise().catch(() => {})
                  trace.push('suspensePromise')
                }
              } else {
                const ref = getWindowRef()
                const range = rng.pick(ranges)
                ref.prepareRead(range, staleTime)
                if (ref.getSnapshot(range).status === 'error') {
                  const pendingBefore = env.pending.length
                  if (ref.retryColdStart(range)) {
                    t.true(
                      env.pending.length > pendingBefore,
                      `window retryColdStart must start a fetch: ${trace.join(' -> ')}`,
                    )
                    ref.suspensePromise(range, staleTime).catch(() => {})
                  } else {
                    ref.releaseColdStart(range)
                  }
                  trace.push(`winColdError(${range.start})`)
                } else {
                  ref.suspensePromise(range, staleTime).catch(() => {})
                  trace.push(`winSuspense(${range.start})`)
                }
              }
            } else if (action === 6) {
              // refetch() or invalidate()
              if (kind === 'relational') relationalRef().refetch()
              else if (kind === 'custom') {
                const ref = env.figbird.query(getCustom())
                if (rng.bool()) ref.refetch()
                else ref.invalidate()
              } else {
                getWindowRef().refetch()
              }
              trace.push('refetch')
            } else if (action <= 9 && env.pending.length > 0) {
              // Settle a random in-flight request (40% failure rate)
              const idx = rng.int(env.pending.length)
              const call = env.pending.splice(idx, 1)[0]!
              const fail = rng.bool(0.4)
              trace.push(`${fail ? 'reject' : 'resolve'}(${call.label})`)
              if (fail) call.reject(new Error(`boom-${step}`))
              else call.resolve()
            } else {
              const ms = rng.pick([0, 25, 120])
              trace.push(`advance(${ms})`)
              await env.clock.advance(ms)
            }
            await flushTasks()
          }

          // Teardown every owner & prepare, resolve remaining calls, advance past leases + gcTime.
          while (owners.length > 0) owners.pop()!()
          while (prepares.length > 0) prepares.pop()!.release()
          for (let guard = 0; guard < 100; guard++) {
            await flushTasks()
            while (env.pending.length > 0) {
              env.pending.shift()!.resolve()
              await flushTasks()
            }
            await env.clock.advance(RENDER_READ_LEASE_MS + gcTime + 500)
            if (env.pending.length === 0) break
          }

          const ctx = trace.join(' -> ')
          t.is(env.pending.length, 0, `pending lifecycle calls did not drain: ${ctx}`)
          // After teardown nothing may stay owned, prepared, prefetched, or fetching. The one
          // by-design leftover is an un-adopted Suspense read, kept for React's retry until cache
          // pressure evicts it (see figbird-instance.test.ts).
          for (const row of env.figbird.inspectRelational()) {
            t.deepEqual(
              [row.subscriberCount, row.prepareCount, row.prefetchCount],
              [0, 0, 0],
              `no relational ref may stay held after teardown: ${ctx}`,
            )
          }
          for (const row of env.figbird.inspect()) {
            // No failed cold reads may remain trapped after their render lease expires.
            t.not(row.status, 'error', `no trapped error query after lease expiry: ${ctx}`)
            t.false(row.isFetching, `no query may still fetch after teardown: ${ctx}`)
            if (row.custom) {
              t.deepEqual(
                [row.subscriberCount, row.prepareCount, row.prefetchCount],
                [0, 0, 0],
                `no custom query may stay held after teardown: ${ctx}`,
              )
            }
          }
          // Evict leftovers as cache pressure would. Only an un-adopted read is evictable, and
          // evicting it must free the store queries it held: any remaining one is a leak.
          for (const ref of readRefs) {
            t.true(ref.evictAbandonedRead(), `${kind} leftover must be an evictable read: ${ctx}`)
          }
          await env.clock.advance(gcTime)
          t.deepEqual(
            env.figbird
              .inspect()
              .filter(row => !row.custom)
              .map(row => row.queryId),
            [],
            `no store query may outlive its readers: ${ctx}`,
          )

          // ErrorBoundary retry + recovery invariant: fail a held cold read, verify
          // releaseColdStart arms retryColdStart, retry restarts the fetch, and unmounting
          // past gcTime leaves zero active relational refs and zero store/custom queries.
          const fresh = coldReadHandle()
          const unsub = fresh.subscribe()
          await flushTasks()
          while (env.pending.length > 0) {
            env.pending.shift()!.reject(new Error('oracle-cold-fail'))
            await flushTasks()
          }
          if (fresh.status() === 'error') {
            fresh.releaseColdStart()
            await flushTasks()
            const pendingBefore = env.pending.length
            t.true(fresh.retryColdStart(), `${kind} retryColdStart must arm and fire: ${ctx}`)
            // A get leaves the adapter one microtask later, once its tick's batch closes.
            await Promise.resolve()
            t.true(
              env.pending.length > pendingBefore,
              `${kind} retryColdStart must start a fetch: ${ctx}`,
            )
            fresh.suspensePromise().catch(() => {})
            while (env.pending.length > 0) {
              env.pending.shift()!.resolve()
              await flushTasks()
            }
            retryOracleHits[kind] += 1
          }
          t.is(fresh.status(), 'success', `${kind} must recover cleanly: ${ctx}`)
          unsub()
          await env.clock.advance(gcTime + 50)
          t.is(env.figbird.inspectRelational().length, 0, `no leaked relational refs: ${ctx}`)
          t.is(
            env.figbird.inspect().length,
            0,
            `no leaked store/custom queries after gcTime: ${ctx}`,
          )

          // Mid-flight dispose invariant: disposing with in-flight calls never throws or leaks unhandledRejection.
          if (kind === 'relational') env.figbird.prepare(getRelational())
          else if (kind === 'custom') env.figbird.prepare(getCustom())
          else getWindowRef().subscribe(() => {}, { range: { start: 0, end: 4 } })
          await flushTasks()
          t.notThrows(() => env.figbird.dispose(), `dispose must not throw: ${ctx}`)
          while (env.pending.length > 0) {
            env.pending.shift()!.reject(new Error('late post-dispose'))
          }
          await flushTasks()
        })
      } finally {
        env.figbird.dispose()
      }
      // Assert per seed, after this seed's last rejection has surfaced, so a failure names it.
      await flushTasks()
      t.deepEqual(
        unhandled.splice(0),
        [],
        `FUZZ_SEED=${seed} must produce zero unhandledRejection events`,
      )
    }

    if (requestedFuzzSeed() === undefined) {
      t.true(retryOracleHits.relational > 0, 'relational ErrorBoundary retry oracle must run')
      t.true(retryOracleHits.custom > 0, 'custom ErrorBoundary retry oracle must run')
      t.true(retryOracleHits.window > 0, 'window ErrorBoundary retry oracle must run')
    }
  },
)

test('a successful sibling range cannot pin an abandoned failed page past the render lease', async t => {
  const env = createFuzzLifecycleEnv(0)
  t.teardown(() => env.figbird.dispose())
  const ref = env.figbird.window(env.figbird.q.jobs.orderBy('rank'), {
    pageSize: 4,
    preloadPages: 0,
    maxPages: 3,
  })
  const first = { start: 0, end: 4 }
  const second = { start: 4, end: 8 }
  ref.prepareRead(first)
  ref.prepareRead(second)
  await flushTasks()
  t.is(env.pending.length, 2)
  env.pending[0]!.reject(new Error('offline'))
  env.pending[1]!.resolve()
  await env.clock.advance(0)
  t.is(ref.getSnapshot(first).status, 'error')
  t.is(ref.getSnapshot(second).status, 'success')
  await env.clock.advance(RENDER_READ_LEASE_MS + 1)
  t.false(env.figbird.inspect().some(row => row.status === 'error'))
})
