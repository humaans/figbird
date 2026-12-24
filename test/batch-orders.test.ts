import assert from 'node:assert/strict'
import test from 'ava'
import { createSchema, FeathersAdapter, Figbird, service } from '../lib'
import { orders } from './orders'
import { TestClock } from './clock'
import { mockFeathers } from './helpers'
import { deferred } from './mutation-test-helpers'

type Task = {
  id: number
  teamId: number
  active: boolean
  rank: number
  title: string
  updatedAt: number
}
type Team = { id: number; name: string }
const schema = createSchema({
  services: { tasks: service<{ item: Task }>(), teams: service<{ item: Team }>() },
  relationships: {
    tasks: ({ one }) => ({
      team: one({ sourceField: 'teamId', destService: 'teams', destField: 'id' }),
    }),
  },
})

function fixture(eventBatchInterval = 10) {
  const clock = new TestClock()
  const first: Task = { id: 1, teamId: 1, rank: 1, title: 'one', active: true, updatedAt: 1 }
  const second = { ...first, id: 2, rank: 2, title: 'two' }
  const feathers = mockFeathers(
    { tasks: { data: { 1: first, 2: second } }, teams: { data: { 1: { id: 1, name: 'old' } } } },
    { queryAwareFind: true },
  )
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    clock,
    staleTime: Infinity,
    eventBatchInterval,
    reconcileCooldown: 0,
    retry: false,
  })
  const page = figbird.queryDesc({
    serviceName: 'tasks',
    method: 'find',
    params: { query: { active: true, $sort: { rank: 1 }, $limit: 1 } },
  })
  return {
    clock,
    figbird,
    first,
    second,
    page,
    tasks: feathers.service('tasks'),
    teams: feathers.service('teams'),
  }
}

// Capture only the next server answer. Any repair reads run normally.
async function holdPage({
  clock,
  tasks,
  page,
}: Pick<ReturnType<typeof fixture>, 'clock' | 'tasks' | 'page'>) {
  const reply = deferred<void>()
  const find = tasks.find.bind(tasks)
  tasks.find = async params => {
    tasks.find = find
    const snapshot = await find(params)
    await reply.promise
    return snapshot
  }
  page.refetch()
  await clock.advance(0)
  assert.equal(tasks.find, find, 'the delayed find started')
  return reply
}

type Step = 'reply' | 'event' | 'tick' | 'save1' | 'save2' | 'ack1' | 'ack2' | 'fail1' | 'fail2'

// The two writes share a lane. Independently a socket event can wait in the
// batch and a stale page can arrive before, between or after the writes.
async function queuedWrites(optimistic1: boolean, optimistic2: boolean, steps: Step[]) {
  const env = fixture()
  const { clock, figbird, first, second, page, tasks } = env
  try {
    const detail = figbird.queryDesc({ serviceName: 'tasks', method: 'get', resourceId: 1 })
    detail.subscribe(() => {})
    page.subscribe(() => {})
    await clock.advance(0)
    const reply = await holdPage(env)

    const remote = { ...first, title: 'remote', updatedAt: 2 }
    let current = remote
    tasks.data[1] = current
    const save = (patch: Partial<Task>) => {
      current = { ...current, ...patch, updatedAt: current.updatedAt + 1 }
      tasks.data[1] = current
    }
    const a = deferred<Task>()
    const b = deferred<Task>()
    let started = 0
    tasks.patch = () => (++started === 1 ? a : b).promise
    const writer = (optimistic: boolean) =>
      optimistic ? figbird.m.tasks : figbird.m.tasks.confirmed
    const edit1 = { active: false }
    const edit2 = { active: true, rank: 3 }
    const results = Promise.allSettled([
      writer(optimistic1).patch(1, edit1),
      writer(optimistic2).patch(1, edit2),
    ])
    await clock.advance(0)
    assert.equal(started, 1)
    let settled = 0
    let received = false
    for (const step of steps) {
      switch (step) {
        case 'reply':
          reply.resolve()
          break
        case 'event':
          received = true
          tasks.emit('patched', remote)
          break
        case 'tick':
          break
        case 'save1':
          save(edit1)
          break
        case 'save2':
          save(edit2)
          break
        case 'ack1':
          a.resolve(current)
          settled++
          break
        case 'ack2':
          b.resolve(current)
          settled++
          break
        case 'fail1':
          a.reject(new Error('first'))
          settled++
          break
        case 'fail2':
          b.reject(new Error('second'))
          settled++
          break
      }
      await clock.advance(step === 'tick' ? 10 : 0)
      assert.equal(started, settled === 0 ? 1 : 2, 'same-row transport order')
      const visible = detail.getSnapshot()?.data
      if (received && (step === 'tick' || step.startsWith('ack') || step.startsWith('fail'))) {
        assert.equal(visible?.title, 'remote', 'received edits survive settlement')
      }
      if (settled < 2 && optimistic2) {
        assert.equal(visible?.rank, 3, 'second edit stays visible')
        assert.equal(visible?.active, true, 'second edit overrides the first')
      } else if (settled === 0 && optimistic1) {
        assert.equal(visible?.active, false, 'first edit stays visible')
        assert.ok(
          page.getSnapshot()?.data?.every(row => row.active),
          'stale reply cannot restore a hidden row',
        )
      }
    }
    assert.deepEqual(
      (await results).map(r => r.status),
      [
        steps.includes('fail1') ? 'rejected' : 'fulfilled',
        steps.includes('fail2') ? 'rejected' : 'fulfilled',
      ],
    )
    const active = [current, second].filter(r => r.active).sort((a, b) => a.rank - b.rank)
    assert.deepEqual(detail.getSnapshot()?.data, current, 'confirmed detail')
    assert.deepEqual(page.getSnapshot()?.data, active.slice(0, 1), 'first page')
    assert.equal(page.getSnapshot()?.meta.total, active.length, 'total')
    assert.equal(page.getSnapshot()?.isFetching, false)
  } finally {
    figbird.dispose()
  }
}

function* writeOrders() {
  const heads: Step[][] = [['fail1'], ['save1', 'ack1']]
  const tails: Step[][] = [['fail2'], ['save2', 'ack2']]
  for (const head of heads) {
    for (const tail of tails) yield* orders([...head, ...tail], ['event', 'tick'], ['reply'])
  }
}

for (const first of [false, true]) {
  for (const second of [false, true]) {
    test.serial(`queued patches, optimistic flags ${first} then ${second}`, async t => {
      const checked = new Set<string>()
      for (const order of writeOrders()) {
        try {
          await queuedWrites(first, second, order)
        } catch (error) {
          t.log(order.join(' → '))
          throw error
        }
        checked.add(order.join(' → '))
      }
      // 30 double failures, 60 orders per single failure and 105 double successes.
      t.is(checked.size, 255)
    })
  }
}

for (const retained of [false, true]) {
  test.serial(
    `a mixed batch publishes both services before a listener emits again, retained=${retained}`,
    async t => {
      for (const order of orders(['task'], ['team'], ['invalidate'])) {
        const { clock, figbird, first, second, page, tasks, teams } = fixture()
        try {
          const task = figbird.queryDesc({ serviceName: 'tasks', method: 'get', resourceId: 1 })
          const team = figbird.queryDesc({ serviceName: 'teams', method: 'get', resourceId: 1 })
          const joined = figbird.query(figbird.q.tasks.get(1).related('team'))
          const seen: string[] = []
          const next = { id: 1, name: 'next' }
          let emitted = false
          const observe = () => {
            const title = task.getSnapshot()?.data?.title
            seen.push(title + '/' + team.getSnapshot()?.data?.name)
            if (title === 'edited' && !emitted) {
              emitted = true
              teams.data[1] = next
              teams.emit('patched', next)
            }
          }
          task.subscribe(observe)
          team.subscribe(observe)
          const unsubscribe = page.subscribe(() => {})
          joined.subscribe(() => {})
          await clock.advance(0)
          if (retained) unsubscribe()
          seen.length = 0
          const reasons: number[] = []
          figbird.events.subscribe(event => {
            if (event.kind === 'reconcile:started' && event.queryId === page.hash())
              reasons.push(new Set(event.causes?.map(cause => cause.traceId)).size)
          })
          const before = tasks.counts.find
          const revised = { ...first, title: 'edited', active: false, updatedAt: 2 }
          const renamed = { id: 1, name: 'new' }
          tasks.data[1] = revised
          teams.data[1] = renamed
          for (const step of order) {
            if (step === 'task') tasks.emit('patched', revised)
            if (step === 'team') teams.emit('patched', renamed)
            if (step === 'invalidate') tasks.emit('patched', { id: 2 })
          }
          const trace = order.join(' → ')
          t.deepEqual(seen, [], trace)
          await clock.advance(10)
          t.deepEqual([...new Set(seen)], ['edited/new', 'edited/next'], trace)
          t.deepEqual(joined.getSnapshot().data, { ...revised, team: next }, trace)
          if (retained) {
            t.is(tasks.counts.find, before, trace)
            page.subscribe(() => {})
            await clock.advance(0)
          }
          t.deepEqual(page.getSnapshot()?.data, [second], trace)
          t.is(tasks.counts.find - before, 1, trace)
          if (!retained) t.deepEqual(reasons, [2], trace)
        } finally {
          figbird.dispose()
        }
      }
    },
  )
}

for (const outcome of ['success', 'failure'] as const) {
  test.serial(`follow-up requests after a fetch settles with ${outcome}`, async t => {
    for (const queued of [false, true]) {
      for (const changed of [false, true]) {
        for (const reaction of ['stay', 'refetch', 'detach'] as const) {
          const label = JSON.stringify({ queued, changed, reaction })
          const env = fixture()
          const { clock, figbird, page, tasks, first } = env
          try {
            let armed = false
            const unsubscribe = page.subscribe(snapshot => {
              if (!armed || snapshot.isFetching) return
              armed = false
              if (reaction === 'detach') unsubscribe()
              if (reaction === 'refetch') page.refetch()
            })
            await clock.advance(0)
            const reply = await holdPage(env)
            if (queued) page.refetch()
            if (changed) {
              tasks.data[1] = { ...first, title: 'fresh', updatedAt: 2 }
              tasks.emit('patched', tasks.data[1])
              await clock.advance(10)
            }
            t.is(tasks.counts.find, 2, label)
            armed = true
            if (outcome === 'failure') reply.reject(new Error('offline'))
            else reply.resolve()
            await clock.advance(0)
            t.false(armed, label)
            if (reaction === 'detach') {
              t.is(tasks.counts.find, 2, label)
              page.subscribe(() => {})
              await clock.advance(0)
            }
            const needsAnother =
              queued || reaction === 'refetch' || (reaction === 'detach' && outcome === 'failure')
            t.is(tasks.counts.find, needsAnother ? 3 : 2, label)
            t.is(page.getSnapshot()?.isFetching, false, label)
            // An event the answer missed is applied on top of it, without another request.
            if (needsAnother || outcome === 'success')
              t.deepEqual(page.getSnapshot()?.data, [tasks.data[1]], label)
          } finally {
            figbird.dispose()
          }
        }
      }
    }
  })
}

test('an event emitted by a subscriber waits for the other subscribers', async t => {
  for (const interval of [0, 10]) {
    for (const order of orders(['emit'], ['observe'])) {
      const { clock, figbird, tasks, first } = fixture(interval)
      try {
        const ref = figbird.queryDesc({ serviceName: 'tasks', method: 'get', resourceId: 1 })
        const seen: string[] = []
        const send = (title: string, updatedAt: number) => {
          tasks.data[1] = { ...first, title, updatedAt }
          tasks.emit('patched', tasks.data[1])
        }
        for (const listener of order) {
          ref.subscribe(state => {
            if (listener === 'emit' && state.data?.title === 'first') send('next', 3)
            if (listener === 'observe' && state.data) seen.push(state.data.title)
          })
        }
        await clock.advance(0)
        seen.length = 0
        send('first', 2)
        await clock.advance(interval)
        t.deepEqual(seen, ['first', 'next'], `${interval}ms, ${order.join(' → ')}`)
      } finally {
        figbird.dispose()
      }
    }
  }
})
