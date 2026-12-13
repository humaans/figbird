import test from 'ava'
import {
  createSchema,
  cursorPagination,
  FeathersAdapter,
  Figbird,
  service,
  type FeathersClient,
  type FeathersParams,
  type FeathersService,
} from '../lib/index.js'
import { flushTasks, TestClock } from './clock.js'
import {
  createRng,
  fuzzSeeds,
  requestedFuzzSeed,
  withFuzzTrace,
  type SeededRng,
} from './fuzz-prng.js'

interface Item {
  id: number
  rank: number
  title: string
  active: boolean
  updatedAt: number
}

/** The fields the oracles compare against server truth. */
const visible = (row: Item) => ({
  id: row.id,
  rank: row.rank,
  title: row.title,
  active: row.active,
})

const schema = createSchema({
  services: { items: service<{ item: Item }>() },
})

interface PendingRequest {
  label: string
  resolve(): void
  reject(error: Error): void
}

type Mode = 'offset' | 'cursor-opaque' | 'cursor-ordering'

function createFuzzPaginationEnv(
  mode: Mode,
  initialRows: Item[],
  {
    filtered = false,
    omitTotal = false,
    pageCap,
    gcTime = 60_000,
    balanceCreates = false,
  }: {
    filtered?: boolean
    omitTotal?: boolean
    pageCap?: number
    gcTime?: number
    balanceCreates?: boolean
  } = {},
) {
  const clock = new TestClock()
  const rows = new Map<number, Item>(initialRows.map(item => [item.id, { ...item }]))
  const listeners = new Map<string, Set<(item: unknown) => void>>()
  const reconnectListeners = new Set<() => void>()
  const pending: PendingRequest[] = []
  let rev = 10
  // The newest request issued for each distinct query, and every request that failed.
  let requestSeq = 0
  const newestRequest = new Map<string, number>()
  const failedRequests = new Set<number>()

  const sortedTruth = (): Item[] =>
    [...rows.values()]
      .filter(item => (!filtered ? true : item.active))
      .sort((a, b) => a.rank - b.rank || a.id - b.id)

  const emit = (event: string, item: Item) => {
    for (const listener of listeners.get(event) ?? []) listener({ ...item })
  }

  const findService = {
    find(params: FeathersParams = {}) {
      const query = (params.query ?? {}) as Record<string, unknown>
      const snapshot = sortedTruth()
      const requestedLimit = typeof query.$limit === 'number' ? query.$limit : 10
      const limit = pageCap === undefined ? requestedLimit : Math.min(requestedLimit, pageCap)

      let response: unknown
      let label: string
      if (mode === 'offset') {
        const skip = typeof query.$skip === 'number' ? query.$skip : 0
        const data = snapshot.slice(skip, skip + limit).map(item => ({ ...item }))
        response = { data, limit, skip, total: snapshot.length }
        label = `offset(skip=${skip},limit=${limit})`
      } else {
        const after = (query.$after as string | null) ?? null
        let start = 0
        if (after !== null) {
          if (mode === 'cursor-ordering') {
            // Keyset cursor encoded as `key:<rank>:<id>` — strictly ordering-stable.
            const [, rankStr, idStr] = after.split(':')
            const afterRank = Number(rankStr)
            const afterId = Number(idStr)
            start = snapshot.findIndex(
              row => row.rank > afterRank || (row.rank === afterRank && row.id > afterId),
            )
            if (start === -1) start = snapshot.length
          } else {
            // Opaque position cursor encoded as `pos:<index>`.
            start = Number(after.slice('pos:'.length))
          }
        }
        const data = snapshot.slice(start, start + limit).map(item => ({ ...item }))
        const end = start + data.length
        const hasNextPage = end < snapshot.length
        const last = data[data.length - 1]
        const first = data[0]
        const endCursor =
          last === undefined
            ? null
            : mode === 'cursor-ordering'
              ? `key:${last.rank}:${last.id}`
              : `pos:${end}`
        const startCursor =
          first === undefined
            ? null
            : mode === 'cursor-ordering'
              ? `key:${first.rank}:${first.id}`
              : `pos:${start}`
        response = {
          data,
          limit,
          hasPreviousPage: start > 0,
          hasNextPage,
          startCursor,
          endCursor,
          ...(query.$total && !omitTotal ? { total: snapshot.length } : {}),
        }
        label = `${mode}(after=${after ?? 'null'},limit=${limit})`
      }

      const id = ++requestSeq
      newestRequest.set(JSON.stringify(query), id)
      return new Promise((resolve, reject) => {
        pending.push({
          label,
          resolve: () => resolve(response),
          reject: error => {
            failedRequests.add(id)
            reject(error)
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
    service: () => findService as unknown as FeathersService,
    io: {
      on(event: string, listener: () => void) {
        if (event === 'reconnect') reconnectListeners.add(listener)
      },
      off(_event: string, listener: () => void) {
        reconnectListeners.delete(listener)
      },
    },
  }

  const adapter = new FeathersAdapter(feathers, {
    ...(mode === 'offset'
      ? {}
      : {
          pagination: {
            items: cursorPagination(
              mode === 'cursor-ordering' ? { cursorStability: 'ordering' } : {},
            ),
          },
        }),
  })

  const figbird = new Figbird({
    schema,
    adapter,
    clock,
    retry: false,
    eventBatchInterval: 0,
    reconcileCooldown: 0,
    reconnectJitter: 0,
    gcTime,
  })

  const mutateServer = (
    rng: ReturnType<typeof createRng>,
    nextIdRef: { current: number },
  ): string => {
    const ids = [...rows.keys()]
    const op = ids.length === 0 ? 0 : rng.int(balanceCreates ? 10 : 5)
    if (balanceCreates ? op <= 2 || (op === 7 && !filtered) : op === 0) {
      const id = nextIdRef.current++
      const item: Item = {
        id,
        rank: rng.int(25),
        title: `created-${id}`,
        active: filtered ? rng.bool(0.75) : true,
        updatedAt: ++rev,
      }
      rows.set(id, item)
      emit('created', item)
      return `create(id=${id},rank=${item.rank},active=${item.active})`
    }
    const id = rng.pick(ids)
    const existing = rows.get(id)!
    if (balanceCreates ? op <= 4 : op === 1) {
      // Value-only patch (same rank, same active)
      const next: Item = { ...existing, title: `v${++rev}`, updatedAt: rev }
      rows.set(id, next)
      emit('patched', next)
      return `patchValue(id=${id})`
    }
    if (balanceCreates ? op <= 6 : op === 2) {
      // Rank change (may reorder across pages)
      const next: Item = { ...existing, rank: rng.int(25), updatedAt: ++rev }
      rows.set(id, next)
      emit('patched', next)
      return `patchRank(id=${id},rank=${next.rank})`
    }
    if ((balanceCreates ? op === 7 : op === 3) && filtered) {
      // Toggle filter membership
      const next: Item = { ...existing, active: !existing.active, updatedAt: ++rev }
      rows.set(id, next)
      emit('patched', next)
      return `toggleActive(id=${id},active=${next.active})`
    }
    // Remove
    rows.delete(id)
    emit('removed', existing)
    return `remove(id=${id})`
  }

  const drainAll = async () => {
    for (let guard = 0; guard < 200; guard++) {
      await flushTasks()
      if (pending.length === 0) {
        await clock.advance(10)
        if (pending.length === 0) break
      }
      while (pending.length > 0) {
        pending.shift()!.resolve()
        await flushTasks()
      }
    }
  }

  const reconnect = () => {
    for (const listener of reconnectListeners) listener()
  }

  /** Settle a random in-flight request out of order; one in five fails transiently. */
  const settleRandomPending = (rng: SeededRng, trace: string[], step: number) => {
    const req = pending.splice(rng.int(pending.length), 1)[0]!
    if (rng.bool(0.2)) {
      trace.push(`reject(${req.label})`)
      req.reject(new Error(`transient-${step}`))
    } else {
      trace.push(`resolve(${req.label})`)
      req.resolve()
    }
  }

  /**
   * Whether the newest request for some query failed. Only then may an error outlive the
   * run: a rejected request that a newer one superseded must never leave one behind.
   */
  const newestRequestFailed = () => [...newestRequest.values()].some(id => failedRequests.has(id))

  return {
    figbird,
    pending,
    sortedTruth,
    mutateServer,
    drainAll,
    reconnect,
    settleRandomPending,
    newestRequestFailed,
  }
}

test('fuzz: .paginate() converges to exact server prefix across offset, opaque cursor, and ordering cursor', async t => {
  const seeds = fuzzSeeds(t, 1, 36)
  const modes: Mode[] = ['offset', 'cursor-opaque', 'cursor-ordering']
  let verifiedLoadMoreGrowth = 0
  let verifiedRebuildDepth = 0
  for (const seed of seeds) {
    const rng = createRng(seed)
    const mode = modes[(seed - 1) % modes.length]!
    const filtered = rng.bool(0.5)
    const includeTotal = rng.bool(0.6)
    const pageSize = rng.pick([2, 3])
    const initialCount = rng.int(9) + 4
    const initialRows: Item[] = Array.from({ length: initialCount }, (_, i) => ({
      id: i + 1,
      rank: i * 2 + 1,
      title: `init-${i + 1}`,
      active: filtered ? rng.bool(0.75) : true,
      updatedAt: 1,
    }))
    const nextIdRef = { current: initialCount + 1 }
    const env = createFuzzPaginationEnv(mode, initialRows, { filtered, balanceCreates: true })
    const trace: string[] = [
      `seed=${seed} mode=${mode} filtered=${filtered} includeTotal=${includeTotal} pageSize=${pageSize}`,
    ]

    try {
      await withFuzzTrace(trace, async () => {
        const base = filtered ? env.figbird.q.items.where({ active: true }) : env.figbird.q.items
        const builder = base.orderBy('rank', 'asc').orderBy('id', 'asc').paginate({
          pageSize,
          includeTotal,
        })
        const ref = env.figbird.query(builder)
        const unsub = ref.subscribe(() => {})
        // Start from two or three loaded pages, so realtime maintenance runs across page
        // boundaries rather than inside page one.
        await env.drainAll()
        const initialPages = rng.int(2) + 2
        trace.push(`preload(${initialPages} pages)`)
        for (let page = 1; page < initialPages; page++) {
          ref.loadMore()
          await env.drainAll()
        }

        const steps = 24
        for (let step = 0; step < steps; step++) {
          const action = rng.int(11)
          if (action <= 2 && env.pending.length > 0) {
            env.settleRandomPending(rng, trace, step)
          } else if (action <= 5) {
            trace.push(env.mutateServer(rng, nextIdRef))
          } else if (action <= 7) {
            // Mostly settle everything first, so loadMore() grows the list rather than
            // meeting a request in flight.
            if (rng.bool(0.75)) {
              trace.push('drain')
              await env.drainAll()
            }
            trace.push('loadMore()')
            ref.loadMore()
          } else if (action === 8) {
            trace.push('refetch()')
            ref.refetch()
          } else if (action === 9) {
            trace.push('reconnect()')
            env.reconnect()
          } else if (env.pending.length > 0) {
            const req = env.pending.shift()!
            trace.push(`resolve(${req.label})`)
            req.resolve()
          }
          await flushTasks()
        }

        await env.drainAll()
        // Recover from a transient failure that hit the newest request for its query:
        // loadMore() retries failed prefix rebuilds; refetch() recovers cold/background errors.
        for (let recover = 0; recover < 3 && env.newestRequestFailed(); recover++) {
          const current = ref.getSnapshot()
          if (current.status === 'error' || current.error !== null) {
            trace.push('recover:refetch()')
            ref.refetch()
            await env.drainAll()
          } else if (current.pagination?.loadMoreError) {
            trace.push('recover:loadMore()')
            ref.loadMore()
            await env.drainAll()
          } else {
            break
          }
        }

        const snap = ref.getSnapshot()
        let ctx = trace.join(' -> ')
        t.is(env.pending.length, 0, `pending fetches did not drain: ${ctx}`)
        t.is(snap.status, 'success', `status should settle to success: ${ctx}`)
        t.false(snap.isFetching, `isFetching should settle false: ${ctx}`)
        t.is(snap.error, null, `error should be null: ${ctx}`)
        if (snap.status !== 'success') {
          unsub()
          return
        }

        const truth = env.sortedTruth()
        const ids = snap.data.map(item => item.id)
        // Zero duplicate IDs
        t.is(new Set(ids).size, ids.length, `no duplicate rows: ${ctx}`)
        if (truth.length > 0) {
          t.true(ids.length > 0, `loaded prefix must not collapse to empty: ${ctx}`)
        }
        // Loaded data must equal exact prefix of sorted server truth
        const expectedPrefix = truth.slice(0, ids.length)
        t.deepEqual(
          snap.data.map(visible),
          expectedPrefix.map(visible),
          `prefix must match server truth: ${ctx}`,
        )
        // hasMore and total must match server truth (offset pagination only learns
        // end-of-list on a partial page, so an exact pageSize multiple keeps hasMore true).
        if (mode !== 'offset') {
          t.is(snap.pagination?.hasMore, ids.length < truth.length, `hasMore mismatch: ${ctx}`)
        } else if (ids.length < truth.length) {
          t.true(
            snap.pagination?.hasMore,
            `offset hasMore should be true with unloaded rows: ${ctx}`,
          )
        } else if (truth.length % pageSize !== 0) {
          t.false(
            snap.pagination?.hasMore,
            `offset hasMore should be false on partial final page: ${ctx}`,
          )
        }
        if (includeTotal) {
          t.is(snap.pagination?.total, truth.length, `total mismatch: ${ctx}`)
        }
        // Pin loadMore(): whenever unloaded rows remain, loadMore() must append the next page.
        if (ids.length < truth.length) {
          trace.push('verify:loadMore()')
          ctx = trace.join(' -> ')
          ref.loadMore()
          await env.drainAll()
          const afterMore = ref.getSnapshot()
          t.is(afterMore.status, 'success', `loadMore status mismatch: ${ctx}`)
          if (afterMore.status === 'success') {
            const expectedNextLen = Math.min(truth.length, ids.length + pageSize)
            t.is(
              afterMore.data.length,
              expectedNextLen,
              `loadMore must advance prefix by next page: ${ctx}`,
            )
            t.deepEqual(
              afterMore.data.map(visible),
              truth.slice(0, expectedNextLen).map(visible),
              `loadMore prefix must match server truth: ${ctx}`,
            )
            verifiedLoadMoreGrowth += 1
          }
        }
        // Pin rebuild depth: when 2+ pages are loaded, a reconnect reconcile must keep
        // every loaded page instead of collapsing back to page 0 (e.g. targetPages = 1).
        const loadedBeforeReconnect = ref.getSnapshot().data?.length ?? 0
        if (loadedBeforeReconnect > pageSize) {
          trace.push('verify:reconnectDepth()')
          ctx = trace.join(' -> ')
          env.reconnect()
          await env.drainAll()
          const afterReconnect = ref.getSnapshot()
          t.is(afterReconnect.status, 'success', `reconnect status mismatch: ${ctx}`)
          if (afterReconnect.status === 'success') {
            t.is(
              afterReconnect.data.length,
              loadedBeforeReconnect,
              `reconnect reconcile must preserve all loaded pages: ${ctx}`,
            )
            t.deepEqual(
              afterReconnect.data.map(visible),
              truth.slice(0, loadedBeforeReconnect).map(visible),
              `rebuilt prefix after reconnect must match server truth: ${ctx}`,
            )
            verifiedRebuildDepth += 1
          }
        }
        unsub()
      })
    } finally {
      env.figbird.dispose()
    }
  }
  if (requestedFuzzSeed() === undefined) {
    t.true(
      verifiedLoadMoreGrowth >= 10,
      `expected loadMore growth oracle to run across multi-page seeds (got ${verifiedLoadMoreGrowth})`,
    )
    t.true(
      verifiedRebuildDepth >= 10,
      `expected reconnect depth oracle to run across multi-page seeds (got ${verifiedRebuildDepth})`,
    )
  }
})

test('fuzz: window() converges to exact visible server slice across offset and cursor scrolls', async t => {
  const seeds = fuzzSeeds(t, 101, 130)
  const modes: Mode[] = ['offset', 'cursor-opaque', 'cursor-ordering']
  for (const seed of seeds) {
    const rng = createRng(seed)
    const mode = modes[(seed - 101) % modes.length]!
    const filtered = rng.bool(0.4)
    const omitTotal = mode !== 'offset' && rng.bool(0.4)
    const pageSize = rng.pick([3, 4])
    const pageCap = rng.bool(0.5) ? 2 : undefined
    const initialCount = rng.int(14) + 2
    const initialRows: Item[] = Array.from({ length: initialCount }, (_, i) => ({
      id: i + 1,
      rank: i * 2 + 1,
      title: `w-${i + 1}`,
      active: filtered ? rng.bool(0.8) : true,
      updatedAt: 1,
    }))
    const nextIdRef = { current: initialCount + 1 }
    const gcTime = rng.bool(0.5) ? 0 : 60_000
    const env = createFuzzPaginationEnv(mode, initialRows, {
      filtered,
      omitTotal,
      ...(pageCap === undefined ? {} : { pageCap }),
      gcTime,
    })
    const preloadPages = rng.pick([0, 1])
    const maxPages = rng.pick([3, 4])
    const trace: string[] = [
      `seed=${seed} mode=${mode} filtered=${filtered} omitTotal=${omitTotal} pageSize=${pageSize} pageCap=${pageCap ?? 'none'} preloadPages=${preloadPages} maxPages=${maxPages} gcTime=${gcTime}`,
    ]

    try {
      await withFuzzTrace(trace, async () => {
        const base = filtered ? env.figbird.q.items.where({ active: true }) : env.figbird.q.items
        const ref = env.figbird.window(base.orderBy('rank', 'asc').orderBy('id', 'asc'), {
          pageSize,
          preloadPages,
          maxPages,
        })

        let range = { start: 0, end: pageSize }
        let unsub = ref.subscribe(() => {}, { range })
        const scrollTo = (start: number, label: string) => {
          range = { start, end: start + pageSize }
          trace.push(`${label}(${range.start}..${range.end})`)
          unsub()
          unsub = ref.subscribe(() => {}, { range })
        }

        const steps = 24
        for (let step = 0; step < steps; step++) {
          const action = rng.int(10)
          if (action <= 2 && env.pending.length > 0) {
            env.settleRandomPending(rng, trace, step)
          } else if (action <= 5) {
            trace.push(env.mutateServer(rng, nextIdRef))
          } else if (action <= 7) {
            // Synchronous range scroll, sometimes past the end of the data
            const maxStart = Math.max(0, env.sortedTruth().length - 1)
            scrollTo(rng.int(maxStart + 3), 'scroll')
          } else if (action === 8) {
            trace.push('refetch()')
            ref.refetch()
          } else if (action === 9) {
            trace.push('reconnect()')
            env.reconnect()
          }
          await flushTasks()
        }

        await env.drainAll()
        // Scrolling back can expose a retained failed page that was outside
        // the previous range. Retry only actual failed requests in either range.
        const recoverRange = async () => {
          for (let recover = 0; recover < 3 && env.newestRequestFailed(); recover++) {
            const current = ref.getSnapshot(range)
            if (current.status === 'error' || current.error !== null) {
              trace.push('recover:refetch()')
              ref.refetch()
              await env.drainAll()
            } else {
              break
            }
          }
        }
        await recoverRange()

        /** Assert the current range against server truth; returns how many rows it compared. */
        const verifyRange = (): number => {
          const snap = ref.getSnapshot(range)
          const ctx = trace.join(' -> ')
          t.is(env.pending.length, 0, `pending window fetches did not drain: ${ctx}`)
          t.is(snap.status, 'success', `window status should settle to success: ${ctx}`)
          t.false(snap.isFetching, `window isFetching should settle false: ${ctx}`)
          t.is(snap.error, null, `window error should be null: ${ctx}`)

          const truth = env.sortedTruth()
          const visibleEnd = Math.min(range.end, truth.length)
          for (let idx = range.start; idx < visibleEnd; idx++) {
            const actual = snap.data.get(idx)
            t.deepEqual(
              actual && visible(actual),
              visible(truth[idx]!),
              `row[${idx}] mismatch: ${ctx}`,
            )
          }
          for (let idx = visibleEnd; idx < range.end; idx++) {
            t.is(snap.data.get(idx), undefined, `stale tail row[${idx}] past truth.length: ${ctx}`)
          }
          if (!omitTotal || range.end >= truth.length) {
            t.is(snap.total, truth.length, `window total mismatch: ${ctx}`)
          }
          return Math.max(0, visibleEnd - range.start)
        }

        const truthLength = env.sortedTruth().length
        if (verifyRange() === 0 && truthLength > 0) {
          // The fuzz run left the range past the data (an overshooting scroll, or rows
          // deleted since): also check the last rows, so every seed compares real data.
          scrollTo(Math.max(0, truthLength - pageSize), 'verify:scroll')
          await env.drainAll()
          await recoverRange()
          t.true(
            verifyRange() > 0,
            `window must show rows after scrolling back: ${trace.join(' -> ')}`,
          )
        }
        unsub()
      })
    } finally {
      env.figbird.dispose()
    }
  }
})
