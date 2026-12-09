import test from 'ava'
import { createSchema, Figbird, service } from '../lib'
import { RENDER_READ_LEASE_MS } from '../lib/core/renderReadLease'
import { TestClock } from './clock'
import { app, schema } from './custom-query-helpers'
import { createTestApp } from './helpers'

// A Suspense read nobody adopts looks the same to figbird whether its render is still
// waiting or was thrown away. These pin how retries behave once its render lease runs out.

type Kind = 'entity' | 'custom' | 'paginate' | 'window'
const KINDS: Kind[] = ['entity', 'custom', 'paginate', 'window']
const HOUR = 60 * 60_000

function setup(
  options: { retry?: number | false; retryDelay?: number; gcTime?: number },
  initial: () => Promise<unknown>,
) {
  const clock = new TestClock()
  const { adapter, feathers, figbird: base } = app()
  base.dispose()
  let requests = 0
  let respond = initial
  feathers.service('api/jobs').find = async () => {
    requests++
    await respond()
    return { data: [{ id: 1, status: 'ok' }], total: 1, limit: 10, skip: 0 }
  }
  adapter.call = async () => {
    requests++
    await respond()
    return { id: 1, status: 'ok' }
  }
  const figbird = new Figbird({ schema, adapter, clock, ...options })
  const window = () =>
    figbird.window(figbird.q.jobs.orderBy('id', 'asc'), {
      pageSize: 2,
      preloadPages: 0,
      maxPages: 3,
    })
  const query = (kind: Exclude<Kind, 'window'>) =>
    kind === 'entity'
      ? figbird.query(figbird.q.jobs.where({ status: 'x' }).all())
      : kind === 'custom'
        ? figbird.query(figbird.q.jobs.getCheck({ id: 1 }))
        : figbird.query(figbird.q.jobs.paginate({ pageSize: 2 }))
  const read = (kind: Kind): Promise<void> =>
    kind === 'window'
      ? window().suspensePromise({ start: 0, end: 2 })
      : query(kind).suspensePromise()
  const subscribe = (kind: Kind): (() => void) =>
    kind === 'window'
      ? window().subscribe(() => {}, { range: { start: 0, end: 2 } })
      : query(kind).subscribe(() => {})
  return {
    clock,
    figbird,
    read,
    subscribe,
    requests: () => requests,
    respondWith: (next: () => Promise<unknown>) => (respond = next),
  }
}

function track(promise: Promise<void>) {
  const result: { status: 'pending' | 'resolved' | 'rejected'; error?: Error } = {
    status: 'pending',
  }
  promise.then(
    () => (result.status = 'resolved'),
    (error: Error) => Object.assign(result, { status: 'rejected', error }),
  )
  return result
}

const offline = () => Promise.reject(new Error('offline'))

for (const kind of KINDS) {
  test(`${kind}: retry: Infinity stops retrying an unadopted read once its lease runs out`, async t => {
    const env = setup({ retry: Infinity }, offline)
    t.teardown(() => env.figbird.dispose())
    const read = track(env.read(kind))

    await env.clock.advance(RENDER_READ_LEASE_MS - 1)
    t.true(env.requests() > 3, 'a suspended render keeps retrying within its lease')
    t.is(read.status, 'pending')

    // Past the lease the next retry decision lets the query fail: a render still waiting
    // gets the error for its boundary, and an abandoned one stops costing requests.
    await env.clock.advance(HOUR)
    t.is(read.status, 'rejected')
    t.is(read.error?.message, 'offline')
    const requests = env.requests()
    await env.clock.advance(HOUR)
    t.is(env.requests(), requests, 'no retries once the lease has run out')
    t.deepEqual(env.figbird.inspect(), [], 'the abandoned read is collected')
  })

  test(`${kind}: retry: Infinity keeps retrying for a mounted subscriber`, async t => {
    const env = setup({ retry: Infinity }, offline)
    t.teardown(() => env.figbird.dispose())
    const unsub = env.subscribe(kind)
    t.teardown(unsub)

    await env.clock.advance(2 * RENDER_READ_LEASE_MS)
    const requests = env.requests()
    await env.clock.advance(RENDER_READ_LEASE_MS)
    t.true(env.requests() > requests, 'retries continue past the lease while mounted')
  })
}

// Finite retries are unchanged: a waiting read is kept through its fetch or retry delay,
// so a request or retry chain that outlasts the lease still settles the render once.
for (const kind of KINDS) {
  test(`${kind}: a fetch longer than the lease still settles the waiting read`, async t => {
    let release = () => {}
    const slow = new Promise<void>(resolve => (release = resolve))
    const env = setup({ gcTime: 0 }, () => slow)
    t.teardown(() => env.figbird.dispose())
    const read = track(env.read(kind))

    await env.clock.advance(RENDER_READ_LEASE_MS + 60_000)
    t.is(read.status, 'pending')
    release()
    await env.clock.advance(0)
    t.is(read.status, 'resolved')
    t.is(env.requests(), 1, 'the slow request is not restarted')
  })

  test(`${kind}: a finite retry chain longer than the lease still rejects the waiting read`, async t => {
    const env = setup({ retry: 3, retryDelay: 2 * 60_000, gcTime: 0 }, offline)
    t.teardown(() => env.figbird.dispose())
    const read = track(env.read(kind))

    await env.clock.advance(HOUR)
    t.is(read.status, 'rejected')
    t.is(read.error?.message, 'offline')
    t.is(env.requests(), 4, 'the chain runs to its limit once, not restarted')
  })
}

test('prepare(): retry: Infinity keeps retrying past the lease while prepared', async t => {
  const env = setup({ retry: Infinity }, offline)
  t.teardown(() => env.figbird.dispose())
  const prepared = env.figbird.prepare(env.figbird.q.jobs.where({ status: 'x' }).all())
  prepared.promise.catch(() => {})

  await env.clock.advance(2 * RENDER_READ_LEASE_MS)
  const requests = env.requests()
  await env.clock.advance(RENDER_READ_LEASE_MS)
  t.true(env.requests() > requests, 'a prepare() pin holds the query in use')
})

test('an unfiltered .all() root stops an unbounded retry once nothing uses it', async t => {
  const env = setup({ retry: Infinity }, () => Promise.resolve())
  t.teardown(() => env.figbird.dispose())
  const ref = env.figbird.query(env.figbird.q.jobs.all())
  await ref.suspensePromise()
  await env.clock.advance(RENDER_READ_LEASE_MS)

  // The service's materialized root alone does not keep an unbounded chain going.
  env.respondWith(offline)
  ref.refetch()
  await env.clock.advance(HOUR)
  const requests = env.requests()
  await env.clock.advance(HOUR)
  t.is(env.requests(), requests)
})

test('relations: retry: Infinity stops retrying a failing relation once the lease runs out', async t => {
  const relationalSchema = createSchema({
    services: {
      issues: service<{ item: { id: number; creatorId: number } }>(),
      users: service<{ item: { id: number } }>(),
    },
    relationships: {
      issues: ({ one }) => ({
        creator: one({ sourceField: 'creatorId', destService: 'users', destField: 'id' }),
      }),
    },
  })
  const clock = new TestClock()
  const {
    adapter,
    feathers,
    figbird: base,
  } = createTestApp(relationalSchema, {
    issues: { data: { 1: { id: 1, creatorId: 7 } } },
    users: { data: {} },
  })
  base.dispose()
  let userRequests = 0
  feathers.service('users').find = async () => {
    userRequests++
    throw new Error('offline')
  }
  const figbird = new Figbird({ schema: relationalSchema, adapter, clock, retry: Infinity })
  t.teardown(() => figbird.dispose())
  const read = track(figbird.query(figbird.q.issues.related('creator')).suspensePromise())

  await clock.advance(RENDER_READ_LEASE_MS - 1)
  t.true(userRequests > 3, 'the relation keeps retrying within the lease')
  await clock.advance(HOUR)
  t.is(read.status, 'rejected')
  const requests = userRequests
  await clock.advance(HOUR)
  t.is(userRequests, requests, 'no relation retries once the lease has run out')
  t.deepEqual(figbird.inspect(), [], 'the abandoned read is collected')
})
