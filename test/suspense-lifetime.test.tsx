import { TestClock } from './clock'
import { suspensePromiseAll } from '../lib/core/relationalQuery'
import { COLD_START_ADOPTION_MS, RENDER_READ_LEASE_MS } from '../lib/core/renderReadLease'
import { Component, Suspense, type ReactNode } from 'react'
import {
  createHooks,
  createSchema,
  service,
  Figbird,
  FigbirdProvider,
  useQueryResult,
} from '../lib'
import { dom, it } from './dom'
import { createTestApp } from './helpers'

const schema = createSchema({
  services: { jobs: service<{ item: { id: number; status: string } }>() },
})
const { q, useQuery, useQueries } = createHooks(schema)

class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  override render() {
    return this.state.failed ? <div className='failed'>Failed</div> : this.props.children
  }
}

it('entity queries: 21 and 40 cold siblings commit without evicting their render reads', async t => {
  for (const count of [21, 40]) {
    const { App, figbird, adapter } = createTestApp(schema, { jobs: { data: {} } })
    t.teardown(() => figbird.dispose())
    adapter.get = async (_service, id) => ({ data: { id, status: 'done' } })
    const d = dom({ onCaughtError: () => {} })
    let renders = 0
    function Sibling({ id }: { id: number }) {
      if (++renders > 400) throw new Error('Suspense retry loop')
      return <span className='ready'>{useQuery(q.jobs.get(id))?.status}</span>
    }
    d.render(
      <App>
        <Boundary>
          <Suspense fallback={<div>Loading</div>}>
            {Array.from({ length: count }, (_, id) => (
              <Sibling key={id} id={id} />
            ))}
          </Suspense>
        </Boundary>
      </App>,
    )
    await d.flush()
    t.is(d.$all('.ready').length, count)
    t.falsy(d.$('.failed'))
    d.unmount()
  }
})

it('entity queries: a prepare pin does not trap an error-boundary retry', async t => {
  const { App, figbird, adapter } = createTestApp(schema, { jobs: { data: {} } })
  t.teardown(() => figbird.dispose())
  adapter.get = async () => {
    throw new Error('offline')
  }
  const builder = q.jobs.get(1)
  const prepared = figbird.prepare(builder)
  await t.throwsAsync(prepared.promise, { message: 'offline' })
  function Probe() {
    return <div className='ready'>{useQuery(builder)?.status}</div>
  }
  const d = dom({ onCaughtError: () => {} })
  d.render(
    <App>
      <Boundary key='first'>
        <Suspense fallback={<div>Loading</div>}>
          <Probe />
        </Suspense>
      </Boundary>
    </App>,
  )
  await d.flush()
  t.truthy(d.$('.failed'))
  adapter.get = async (_service, id) => ({ data: { id, status: 'recovered' } })
  d.render(
    <App>
      <Boundary key='retry'>
        <Suspense fallback={<div>Loading</div>}>
          <Probe />
        </Suspense>
      </Boundary>
    </App>,
  )
  await d.flush()
  t.is(d.$('.ready')?.textContent, 'recovered')
  d.unmount()
  prepared.release()
})

it('entity queries: a non-Suspense reader does not trap a boundary retry', async t => {
  for (const parallel of [false, true]) {
    const { App, figbird, adapter } = createTestApp(schema, { jobs: { data: {} } })
    t.teardown(() => figbird.dispose())
    let calls = 0
    adapter.get = async () => {
      calls++
      throw new Error('offline')
    }
    const builder = q.jobs.get(1)
    function Holder() {
      const result = useQueryResult(builder, { suspense: false })
      return <div className='holder'>{result.status}</div>
    }
    function Probe() {
      return <div className='ready'>{useQuery(builder)?.status}</div>
    }
    function ParallelProbe() {
      return <div className='ready'>{useQueries([builder])[0]?.status}</div>
    }
    const d = dom({ onCaughtError: () => {} })
    const tree = (key: string) => (
      <App>
        <Holder />
        <Boundary key={key}>
          <Suspense fallback={<div>Loading</div>}>
            {parallel ? <ParallelProbe /> : <Probe />}
          </Suspense>
        </Boundary>
      </App>
    )
    d.render(tree('first'))
    await d.flush()
    t.truthy(d.$('.failed'))
    t.is(d.$('.holder')?.textContent, 'error')
    await d.flush()
    t.is(calls, 1, 'the holder does not automatically restart failed reads')
    adapter.get = async (_service, id) => {
      calls++
      return { data: { id, status: 'recovered' } }
    }
    d.render(tree('retry'))
    await d.flush()
    t.is(d.$('.ready')?.textContent, 'recovered')
    t.is(d.$('.holder')?.textContent, 'success')
    t.is(calls, 2)
    d.unmount()
  }
})

it('entity queries: unused references become eligible for budget eviction', async t => {
  const { figbird: original, adapter } = createTestApp(schema, { jobs: { data: {} } })
  original.dispose()
  const clock = new TestClock()
  const figbird = new Figbird({ schema, adapter, clock, retry: false })
  t.teardown(() => figbird.dispose())
  let calls = 0
  adapter.get = async (_service, id) => {
    calls++
    return { data: { id, status: 'unused' } }
  }
  const first = figbird.query(q.jobs.get(0))
  for (let id = 1; id < 40; id++) figbird.query(q.jobs.get(id))
  t.is(calls, 0)
  await clock.advance(RENDER_READ_LEASE_MS + 1)
  t.not(figbird.query(q.jobs.get(0)), first)
  t.is(calls, 0)
})

it('entity queries: lease expiry during a long boundary refetches expired reads at most once and still commits', async t => {
  for (const waitingOn of ['fetch', 'backoff']) {
    const { figbird: original, adapter } = createTestApp(schema, { jobs: { data: {} } })
    original.dispose()
    const clock = new TestClock()
    const figbird = new Figbird({
      schema,
      adapter,
      clock,
      gcTime: 0,
      staleTime: Infinity,
      retry: 1,
      retryDelay: RENDER_READ_LEASE_MS + 100,
    })
    t.teardown(() => figbird.dispose())
    const calls = new Map<string | number, number>()
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    adapter.get = async (_service, id) => {
      const attempt = (calls.get(id) ?? 0) + 1
      calls.set(id, attempt)
      if (id === 20 && waitingOn === 'fetch') await gate
      if (id === 20 && waitingOn === 'backoff' && attempt === 1) throw new Error('retry later')
      return { data: { id, status: 'done' } }
    }
    const d = dom({ onCaughtError: () => {} })
    let renders = 0
    function Sibling({ id }: { id: number }) {
      if (++renders > 400) throw new Error('Suspense retry loop after expiry')
      return <span className='ready'>{useQuery(q.jobs.get(id))?.status}</span>
    }
    d.render(
      <FigbirdProvider figbird={figbird}>
        <Boundary>
          <Suspense fallback={<div className='waiting'>Loading</div>}>
            {Array.from({ length: 21 }, (_, id) => (
              <Sibling key={id} id={id} />
            ))}
          </Suspense>
        </Boundary>
      </FigbirdProvider>,
    )
    await d.flush()
    t.truthy(d.$('.waiting'))
    t.is(calls.size, 21)
    await d.flush(() => clock.advance(RENDER_READ_LEASE_MS + 1))
    t.is(calls.get(0), 1, 'expiry alone does not start another fetch')
    t.is(calls.get(20), 1, 'the waiting read is retained during its fetch or retry delay')
    if (waitingOn === 'fetch') await d.flush(() => release())
    else await d.flush(() => clock.advance(99))
    await d.flush()
    t.is(d.$all('.ready').length, 21)
    t.falsy(d.$('.failed'))
    t.is(calls.get(0), 2, 'an expired sibling is fetched again')
    for (let id = 1; id < 20; id++)
      t.true((calls.get(id) ?? 0) <= 2, 'no sibling enters a refetch loop')
    t.is(calls.get(20), waitingOn === 'fetch' ? 1 : 2)
    d.unmount()
  }
})

it("entity queries: a read is adopted as the render's own only shortly after it settles", async t => {
  const cases = [
    // A boundary held briefly by a sibling: the read is still this render's own.
    { elapsed: 10_000, staleTime: 0, calls: 1 },
    // Later, it is cached data like any other and the reader's staleTime decides.
    { elapsed: COLD_START_ADOPTION_MS + 1000, staleTime: 0, calls: 2 },
    { elapsed: 290_000, staleTime: 60_000, calls: 2 },
    { elapsed: 290_000, staleTime: 300_000, calls: 1 },
    { elapsed: RENDER_READ_LEASE_MS + 1000, staleTime: 1000, calls: 2 },
  ]
  for (const { elapsed, staleTime, calls: expected } of cases) {
    const { figbird: original, adapter } = createTestApp(schema, { jobs: { data: {} } })
    original.dispose()
    const clock = new TestClock()
    const figbird = new Figbird({ schema, adapter, clock, retry: false })
    t.teardown(() => figbird.dispose())
    let calls = 0
    adapter.get = async (_service, id) => {
      calls++
      return { data: { id, status: `fetch ${calls}` } }
    }
    // A snapshot has no realtime maintenance, so only a fetch can refresh it.
    const builder = q.jobs.get(1).snapshot()
    // A suspended render that has not committed starts the read and leaves it unowned.
    await figbird.query(builder).suspensePromise()
    t.is(calls, 1)
    await clock.advance(elapsed)

    const ref = figbird.query(builder)
    const release = ref.subscribe(() => {}, { staleTime })
    await clock.advance(0)
    t.is(calls, expected, `after ${elapsed}ms with staleTime ${staleTime}`)
    t.is(ref.getSnapshot().data?.status, `fetch ${expected}`)
    release()
  }
})

it('releasing a pin while a Suspense read is pending does not strand the read', async t => {
  for (const pin of ['prepare', 'prefetch']) {
    const { figbird: original, adapter } = createTestApp(schema, { jobs: { data: {} } })
    original.dispose()
    const clock = new TestClock()
    const figbird = new Figbird({ schema, adapter, clock, retry: false })
    t.teardown(() => figbird.dispose())
    let land!: () => void
    const landed = new Promise<void>(resolve => {
      land = resolve
    })
    let calls = 0
    adapter.get = async (_service, id) => {
      calls++
      await landed
      return { data: { id, status: 'done' } }
    }
    const builder = q.jobs.get(1)
    const prepared = pin === 'prepare' ? figbird.prepare(builder) : null
    if (pin === 'prefetch') figbird.prefetch(builder, { staleTime: 50 })
    // What a suspended render holds: the promise React waits on before rendering again.
    const read = figbird.query(builder).suspensePromise()

    // The pin goes away before the slow fetch lands.
    prepared?.release()
    await clock.advance(60)
    land()
    const outcome = await Promise.race([
      read.then(() => 'settled'),
      new Promise(resolve => setTimeout(() => resolve('still pending'), 100)),
    ])
    t.is(outcome, 'settled', pin)
    t.is(calls, 1, pin)
    t.is(figbird.query(builder).getSnapshot().data?.status, 'done', pin)
    // Committing a staleTime: 0 subscriber adopts the handed-over render read without refetching.
    const unsub = figbird.query(builder).subscribe(() => {}, { staleTime: 0 })
    await clock.advance(0)
    t.is(calls, 1, `${pin}: committing after handoff does not refetch`)
    unsub()
  }
})

it('entity queries: a failed prepare pin retries in place without orphaning the ref', async t => {
  const { App, figbird, adapter } = createTestApp(schema, { jobs: { data: {} } })
  t.teardown(() => figbird.dispose())
  let calls = 0
  adapter.get = async () => {
    calls++
    throw new Error('offline')
  }
  const builder = q.jobs.get(1)
  const prepared = figbird.prepare(builder)
  const initialRef = figbird.query(builder)
  await t.throwsAsync(prepared.promise, { message: 'offline' })
  function Probe() {
    return <div className='ready'>{useQuery(builder)?.status}</div>
  }
  const d = dom({ onCaughtError: () => {} })
  d.render(
    <App>
      <Boundary key='first'>
        <Suspense fallback={<div>Loading</div>}>
          <Probe />
        </Suspense>
      </Boundary>
    </App>,
  )
  await d.flush()
  t.truthy(d.$('.failed'))
  t.is(figbird.query(builder), initialRef, 'prepare pin keeps the same ref alive')
  adapter.get = async (_service, id) => {
    calls++
    return { data: { id, status: 'recovered' } }
  }
  d.render(
    <App>
      <Boundary key='retry'>
        <Suspense fallback={<div>Loading</div>}>
          <Probe />
        </Suspense>
      </Boundary>
    </App>,
  )
  await d.flush()
  t.is(d.$('.ready')?.textContent, 'recovered')
  t.is(figbird.query(builder), initialRef, 'boundary retry recovers the pinned ref in place')
  t.is(calls, 2)
  d.unmount()
  prepared.release()
})

it('useQueries does not start a cold sibling fetch when an earlier sibling is already errored', async t => {
  const { App, figbird, adapter } = createTestApp(schema, { jobs: { data: {} } })
  t.teardown(() => figbird.dispose())
  const calls: (string | number)[] = []
  adapter.get = async (_service, id) => {
    calls.push(id)
    if (id === 1) throw new Error('offline')
    return { data: { id, status: 'ok' } }
  }
  const failed = q.jobs.get(1)
  const cold = q.jobs.get(2)
  // Seed job 1 into an error state held by a non-Suspense reader.
  const holdRelease = figbird.query(failed).subscribe(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))
  t.deepEqual(calls, [1])

  function Probe() {
    const [first, second] = useQueries([failed, cold])
    return (
      <div className='ready'>
        {first?.status}:{second?.status}
      </div>
    )
  }
  const d = dom({ onCaughtError: () => {} })
  d.render(
    <App>
      <Boundary>
        <Suspense fallback={<div>Loading</div>}>
          <Probe />
        </Suspense>
      </Boundary>
    </App>,
  )
  await d.flush()
  t.truthy(d.$('.failed'))
  t.deepEqual(calls, [1], 'cold sibling 2 was not fetched during a render that throws sibling 1')
  d.unmount()
  holdRelease()
})

it('a parallel read does not retry a held failure before a reader has thrown it', async t => {
  const { App, figbird, adapter } = createTestApp(schema, { jobs: { data: {} } })
  t.teardown(() => figbird.dispose())
  let calls = 0
  let fail!: (error: Error) => void
  adapter.get = () => {
    calls++
    return new Promise((_resolve, reject) => {
      fail = reject
    })
  }
  const builder = q.jobs.get(1)
  function Holder() {
    return <div className='holder'>{useQueryResult(builder, { suspense: false }).status}</div>
  }
  function Probe() {
    return <div className='ready'>{useQueries([builder])[0]?.status}</div>
  }
  const d = dom({ onCaughtError: () => {} })
  d.render(
    <App>
      <Holder />
      <Boundary>
        <Suspense fallback={<div>Loading</div>}>
          <Probe />
        </Suspense>
      </Boundary>
    </App>,
  )
  await d.flush()
  t.is(calls, 1)

  // Let the group release this failed read before React renders the error.
  await d.flush(async () => {
    fail(new Error('offline'))
    await new Promise(resolve => setTimeout(resolve, 10))
  })
  await d.flush()
  t.truthy(d.$('.failed'))
  t.is(d.$('.holder')?.textContent, 'error')
  t.is(calls, 1, 'only a boundary reset may retry')
  d.unmount()
})

it('a parallel read does not evict an unowned failure before a reader has thrown it', async t => {
  const { App, figbird, adapter } = createTestApp(schema, { jobs: { data: {} } })
  t.teardown(() => figbird.dispose())
  let calls = 0
  let fail!: (error: Error) => void
  adapter.get = () => {
    calls++
    return new Promise((_resolve, reject) => {
      fail = reject
    })
  }
  const builder = q.jobs.get(1)
  function Probe() {
    return <div className='ready'>{useQueries([builder])[0]?.status}</div>
  }
  const d = dom({ onCaughtError: () => {} })
  d.render(
    <App>
      <Boundary>
        <Suspense fallback={<div>Loading</div>}>
          <Probe />
        </Suspense>
      </Boundary>
    </App>,
  )
  await d.flush()
  t.is(calls, 1)

  // Let the group release this failed read before React renders the error.
  await d.flush(async () => {
    fail(new Error('offline'))
    await new Promise(resolve => setTimeout(resolve, 10))
  })
  await d.flush()
  t.truthy(d.$('.failed'))
  t.is(calls, 1, 'unowned failure stays long enough for React to throw it')
  d.unmount()
})

for (const order of ['staggered', 'together', 'reversed']) {
  it('one boundary reset retries both parallel failures, ' + order, async t => {
    const { App, figbird, adapter } = createTestApp(schema, { jobs: { data: {} } })
    t.teardown(() => figbird.dispose())
    const calls: Array<string | number> = []
    let failFirst!: (error: Error) => void
    let failSecond!: (error: Error) => void
    let recover = false
    adapter.get = (_service, id) => {
      calls.push(id)
      if (recover) return Promise.resolve({ data: { id, status: `ok-${id}` } })
      return new Promise((_resolve, reject) => {
        if (id === 1) failFirst = reject
        else failSecond = reject
      })
    }
    const first = q.jobs.get(1)
    const second = q.jobs.get(2)
    function Probe() {
      const [a, b] = useQueries([first, second])
      return (
        <div className='ready'>
          {a?.status},{b?.status}
        </div>
      )
    }
    const d = dom({ onCaughtError: () => {} })
    const view = (attempt: number) => (
      <App>
        <Boundary key={attempt}>
          <Suspense fallback={<div>Loading</div>}>
            <Probe />
          </Suspense>
        </Boundary>
      </App>
    )
    d.render(view(1))
    await d.flush()
    t.deepEqual(calls, [1, 2])

    if (order === 'staggered') {
      await d.flush(() => failFirst(new Error('first failed')))
      t.truthy(d.$('.failed'))
      await d.flush(async () => {
        failSecond(new Error('second failed'))
        await new Promise(resolve => setTimeout(resolve, 10))
      })
    } else {
      // Both promises reject before React renders the first error.
      await d.flush(() => {
        const failures = order === 'reversed' ? [failSecond, failFirst] : [failFirst, failSecond]
        for (const reject of failures) reject(new Error('failed'))
      })
      t.truthy(d.$('.failed'))
    }

    // Boundary retry must refetch both cleanly instead of throwing the second's stale error.
    recover = true
    await d.flush(() => d.render(view(2)))
    await d.flush()
    t.falsy(d.$('.failed'))
    t.is(d.$('.ready')?.textContent, 'ok-1,ok-2')
    t.deepEqual(calls, [1, 2, 1, 2])
    d.unmount()
  })
}

for (const pendingSibling of [false, true]) {
  const scenario = pendingSibling ? 'while a third query loads' : 'without a timer'
  it(`boundary reset retries a late failure held by another reader ${scenario}`, async t => {
    const { App, figbird, adapter } = createTestApp(schema, { jobs: { data: {} } })
    t.teardown(() => figbird.dispose())
    const calls: Array<string | number> = []
    let failFirst!: (error: Error) => void
    let failSecond!: (error: Error) => void
    let finishThird!: () => void
    let recover = false
    adapter.get = (_service, id) => {
      calls.push(id)
      if (recover) return Promise.resolve({ data: { id, status: `ok-${id}` } })
      return new Promise((resolve, reject) => {
        if (id === 1) failFirst = reject
        else if (id === 2) failSecond = reject
        else finishThird = () => resolve({ data: { id, status: 'ok-3' } })
      })
    }
    const initial = pendingSibling ? [1, 2, 3] : [1, 2]
    const queries = initial.map(id => q.jobs.get(id))
    function Holder() {
      return (
        <div className='holder'>{useQueryResult(q.jobs.get(2), { suspense: false }).status}</div>
      )
    }
    function Probe() {
      const [a, b] = useQueries(queries)
      return (
        <div className='ready'>
          {a?.status},{b?.status}
        </div>
      )
    }
    const d = dom({ onCaughtError: () => {} })
    const view = (attempt: number) => (
      <App>
        <Holder />
        <Boundary key={attempt}>
          <Suspense fallback={<div>Loading</div>}>
            <Probe />
          </Suspense>
        </Boundary>
      </App>
    )
    d.render(view(1))
    await d.flush()
    t.deepEqual(calls, initial)

    await d.flush(() => failFirst(new Error('first failed')))
    t.truthy(d.$('.failed'))

    // Held second sibling fails after the boundary already caught the first failure.
    await d.flush(() => failSecond(new Error('second failed')))
    t.is(d.$('.holder')?.textContent, 'error')
    t.deepEqual(calls, initial)

    recover = true
    await d.flush(() => d.render(view(2)))
    t.deepEqual(calls, [...initial, 2, 1], 'retry starts before the third query finishes')
    if (pendingSibling) await d.flush(finishThird)
    await d.flush()
    t.falsy(d.$('.failed'))
    t.is(d.$('.ready')?.textContent, 'ok-1,ok-2')
    d.unmount()
  })
}

it('an unobserved parallel failure is evicted when its render lease expires', async t => {
  const clock = new TestClock()
  const { figbird, adapter } = createTestApp(schema, { jobs: { data: {} } }, { clock })
  t.teardown(() => figbird.dispose())
  let calls = 0
  let fail!: (error: Error) => void
  adapter.get = (_service, id) => {
    calls++
    if (calls === 1) {
      return new Promise((_resolve, reject) => {
        fail = reject
      })
    }
    return Promise.resolve({ data: { id, status: 'recovered' } })
  }

  const builder = q.jobs.get(1)
  const firstRef = figbird.query(builder)
  const aggregate = suspensePromiseAll([firstRef]).catch(() => {})
  t.is(calls, 1)

  // Let the group release the failed read without any reader throwing it.
  fail(new Error('offline'))
  await aggregate
  await new Promise(resolve => setTimeout(resolve, 10))
  t.is(firstRef.getSnapshot().status, 'error')

  // Once the render lease expires, the abandoned failure is torn down and evicted even
  // below the abandoned-read budget, so a later read fetches fresh.
  await clock.advance(RENDER_READ_LEASE_MS)
  const nextRef = figbird.query(builder)
  t.not(nextRef, firstRef)
  await nextRef.suspensePromise()
  t.is(nextRef.getSnapshot().status, 'success')
  t.is(calls, 2)
})
