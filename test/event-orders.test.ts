import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'ava'
import { createSchema, FeathersAdapter, Figbird, service } from '../lib'
import { TestClock } from './clock'
import { mockFeathers } from './helpers'
import { deferred } from './mutation-test-helpers'

type Row = { id: number; active: boolean; rank: number; title: string; updatedAt: number }
const schema = createSchema({ services: { items: service<{ item: Row }>() } })
const row = (id: number): Row => ({ id, rank: id, title: 'old', active: true, updatedAt: 1 })

type Step =
  | 'change'
  | 'event'
  | 'reconnect'
  | 'read'
  | 'reply'
  | 'commit'
  | 'ack'
  | 'reject'
  | 'echo'

// Pick any chain's head. Each legal schedule has exactly one such first step.
function* orders(...chains: Step[][]): Generator<Step[]> {
  if (chains.every(chain => !chain.length)) yield []
  for (const [i, [head, ...tail]] of chains.entries()) {
    if (!head) continue
    for (const rest of orders(...chains.map((chain, j) => (i === j ? tail : chain)))) {
      yield [head, ...rest]
    }
  }
}

// One row can cross both the filter and the page boundary. Immutable replacements
// let a server read, the socket and a write acknowledgement carry different versions.
async function run(initial: Row, patch: Partial<Row>, optimistic: boolean, order: Step[]) {
  const one = row(1)
  const two = row(2)
  let current = initial
  const io = new EventEmitter()
  const feathers = Object.assign(
    mockFeathers({ items: { data: { 1: one, 2: two, 3: initial } } }, { queryAwareFind: true }),
    { io },
  )
  const items = feathers.service('items')
  const clock = new TestClock()
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    clock,
    eventBatchInterval: 0,
    reconcileCooldown: 0,
    reconnectJitter: 0,
    retry: false,
  })
  const detail = figbird.queryDesc({ serviceName: 'items', method: 'get', resourceId: 3 })
  const frozen = figbird.query(figbird.q.items.get(3).snapshot())
  const pages = [
    [0, 0],
    [0, 2],
    [1, 1],
    [0, 4],
  ] as const
  const windows = pages.map(([skip, limit]) => ({
    skip,
    limit,
    ref: figbird.queryDesc({
      serviceName: 'items',
      method: 'find',
      params: { query: { active: true, $sort: { rank: 1 }, $skip: skip, $limit: limit } },
    }),
  }))

  // A fresh server answer by construction. No Figbird matcher, comparator,
  // membership bookkeeping or forced final refresh.
  const check = () => {
    const active = [one, two, current].filter(r => r.active).sort((a, b) => a.rank - b.rank)
    const state = detail.getSnapshot()
    assert.equal(state?.status, 'success')
    assert.equal(state.isFetching, false)
    assert.equal(state.error, null)
    assert.deepEqual(state.data, current, 'detail')
    for (const { skip, limit, ref } of windows) {
      const snapshot = ref.getSnapshot()
      const label = `skip ${skip}, limit ${limit}`
      assert.equal(snapshot?.status, 'success')
      assert.equal(snapshot.isFetching, false)
      assert.equal(snapshot.error, null)
      assert.deepEqual(snapshot.data, active.slice(skip, skip + limit), 'rows at ' + label)
      assert.equal(snapshot.meta.total, active.length, 'total at ' + label)
    }
  }
  try {
    detail.subscribe(() => {})
    frozen.subscribe(() => {})
    await clock.advance(0)
    for (const { ref } of windows) ref.subscribe(() => {})
    await clock.advance(0)
    check()

    const finds = items.counts.find
    const find = items.find.bind(items)
    let pageRequests = 0
    items.find = params => {
      if (params?.query?.$limit === 2) pageRequests++
      return find(params)
    }

    const ack = deferred<Row>()
    items.patch = () => ack.promise
    const mutation = optimistic ? figbird.m.items : figbird.m.items.confirmed
    const result = mutation.patch(3, { title: 'mine' }).catch((e: unknown) => e)
    const release = deferred<void>()
    const get = items.get.bind(items)

    const change = (fields: Partial<Row>) => {
      current = { ...current, ...fields, updatedAt: current.updatedAt + 1 }
      items.data[3] = current
      return current
    }
    let remote: Row | undefined
    let local: Row | undefined
    let pending = true
    const error = new Error('rejected')
    await clock.advance(0)
    if (optimistic) assert.equal(detail.getSnapshot()?.data?.title, 'mine')

    const delivered = new Set<Step>()
    for (const step of order) {
      switch (step) {
        case 'change':
          remote = change(patch)
          break
        case 'event':
          assert.ok(remote)
          items.emit('patched', remote)
          break
        case 'reconnect':
          io.emit('reconnect')
          break
        case 'commit':
          local = change({ title: 'mine' })
          break
        case 'echo':
          assert.ok(local)
          items.emit('patched', local)
          break
        case 'ack':
          assert.ok(local)
          ack.resolve(local)
          pending = false
          break
        case 'reject':
          ack.reject(error)
          pending = false
          break
        case 'read':
          items.get = async id => {
            items.get = get
            const snapshot = await get(id)
            await release.promise
            return snapshot
          }
          detail.refetch()
          break
        case 'reply':
          release.resolve()
          break
      }
      await clock.advance(0)
      delivered.add(step)
      if (
        step === 'reply' &&
        !initial.active &&
        pending &&
        !delivered.has('event') &&
        !delivered.has('reconnect')
      ) {
        for (const { ref } of windows) {
          assert.ok(
            !ref.getSnapshot()?.data?.some(item => item.id === 3),
            'a sibling read cannot add a member',
          )
        }
      }
      if (step === 'read') assert.equal(items.get, get, 'detail request started')
      if (pending && optimistic)
        assert.equal(detail.getSnapshot()?.data?.title, 'mine', 'pending draft')
      assert.deepEqual(frozen.getSnapshot().data, initial, 'frozen detail')
    }
    assert.deepEqual(await result, order.includes('reject') ? error : local)
    check()
    return { pageRequests, totalRequests: items.counts.find - finds }
  } finally {
    figbird.dispose()
  }
}

function* schedules() {
  for (const signal of ['event', 'reconnect'] as const) {
    yield* orders(['change', signal], ['read', 'reply'], ['reject'])
    yield* orders(['change', signal], ['read', 'reply'], ['commit', 'ack'])
  }
}

for (const [name, initial, patch] of [
  ['join beyond page one', { ...row(3), active: false }, { active: true }],
  ['leave beyond page one', row(3), { active: false }],
  ['move onto page one', row(3), { rank: 0 }],
  ['move off page one', { ...row(3), rank: 0 }, { rank: 3 }],
  ['join on page one', { ...row(3), active: false }, { active: true, rank: 0 }],
  ['leave on page one', { ...row(3), rank: 0 }, { active: false }],
] as const) {
  for (const optimistic of [false, true]) {
    test.serial(`event orders: ${name}, optimistic=${optimistic}`, async t => {
      const checked = new Set<string>()
      for (const order of schedules()) {
        const trace = order.join(' → ')
        try {
          await run(initial, patch, optimistic, order)
        } catch (error) {
          t.log(trace)
          throw error
        }
        checked.add(trace)
      }
      // Two signals, each with 5!/(2!²) rejected and 6!/(2!³) accepted schedules.
      t.is(checked.size, 240)
    })
  }
}
for (const optimistic of [false, true]) {
  test.serial(
    `a title write outside the filter leaves page one alone, optimistic=${optimistic}`,
    async t => {
      const writes: Step[][] = [
        ['commit', 'echo', 'ack'],
        ['commit', 'ack', 'echo'],
      ]
      for (const write of writes) {
        for (const order of orders(['read', 'reply'], write)) {
          const { pageRequests, totalRequests } = await run(
            { ...row(3), active: false },
            {},
            optimistic,
            order,
          )
          const trace = order.join(' → ')
          // Page one shows every counted row. Other windows may count unseen rows
          // and need to check if the detail read brought the new version first.
          t.is(pageRequests, 0, trace)
          const detailFirst =
            order.indexOf('commit') < order.indexOf('read') &&
            order.indexOf('reply') < Math.min(order.indexOf('echo'), order.indexOf('ack'))
          if (!detailFirst) t.is(totalRequests, 0, trace)
        }
      }
    },
  )
}
