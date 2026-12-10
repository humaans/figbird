/**
 * `get(id)` reads a row the entity cache already holds: finds and gets return the
 * same full objects, so a row a list loaded is the row a get would fetch. The get
 * starts from it — no loading state, no Suspense fallback — and `staleTime` decides
 * whether it is revalidated in the background, as for any warm query.
 */
import test from 'ava'
import { Suspense } from 'react'
import { createHooks, createSchema, service } from '../lib'
import { TestClock, flushTasks } from './clock.js'
import { dom, it } from './dom.js'
import { createTestApp, waitFor, type TestItem } from './helpers'
import { deferred } from './mutation-test-helpers'

interface Person extends TestItem {
  id: number
  name: string
  status: string
}

const schema = createSchema({
  services: {
    people: service<{ item: Person }>(),
  },
})

const { q, useQuery, useFind, useGet } = createHooks(schema)

const ada: Person = { id: 1, name: 'Ada', status: 'active' }
const grace: Person = { id: 2, name: 'Grace', status: 'archived' }
const alan: Person = { id: 3, name: 'Alan', status: 'active' }

function createApp(clock?: TestClock) {
  const app = createTestApp(
    schema,
    { people: { data: { 1: ada, 2: grace, 3: alan } } },
    { queryAwareFind: true, ...(clock ? { clock } : {}) },
  )
  return { ...app, people: app.feathers.service('people') }
}

interface Readable {
  subscribe(fn: () => void, options?: { staleTime?: number }): () => void
  getSnapshot(): { status: string; isFetching: boolean }
}

/** Subscribe for the rest of the test and wait for the first result. */
async function load<R extends Readable>(t: { teardown(fn: () => void): void }, ref: R): Promise<R> {
  t.teardown(ref.subscribe(() => {}))
  await waitFor(() => ref.getSnapshot().status !== 'loading', 'the query to load')
  return ref
}

test('get(id) of a row a list loaded starts from the cache without fetching', async t => {
  const { figbird, people } = createApp()
  await load(t, figbird.query(q.people.limit(2)))

  const detail = figbird.query(q.people.get(1))
  t.teardown(detail.subscribe(() => {}))
  t.like(detail.getSnapshot(), { status: 'success', isFetching: false, data: ada })

  await flushTasks()
  t.is(people.counts.get, 0, 'a fresh list vouches for the row')

  // The get owns the row like any other reader: realtime keeps it current.
  await people.patch(1, { name: 'Ada L.' })
  await waitFor(() => detail.getSnapshot().data?.name === 'Ada L.', 'the realtime patch')
  t.is(people.counts.get, 0)
})

test('a cached row is as fresh as the query that fetched it', async t => {
  const clock = new TestClock()
  const { figbird, people } = createApp(clock)
  await load(t, figbird.query(q.people.limit(2)))
  // The server row moves on without an event, so only a refetch can show it.
  people.data[2] = { ...grace, name: 'Grace H.' }

  await clock.advance(30_000)
  const fresh = figbird.query(q.people.get(1))
  t.teardown(fresh.subscribe(() => {}, { staleTime: 60_000 }))
  t.like(fresh.getSnapshot(), { status: 'success', isFetching: false, data: ada })

  await clock.advance(30_000)
  const stale = figbird.query(q.people.get(2))
  t.teardown(stale.subscribe(() => {}, { staleTime: 60_000 }))
  t.like(
    stale.getSnapshot(),
    { status: 'success', isFetching: true, data: grace },
    'a stale row is shown while it revalidates',
  )

  await flushTasks()
  t.like(stale.getSnapshot(), { isFetching: false, data: { name: 'Grace H.' } })
  t.is(people.counts.get, 1, 'only the stale row was fetched')
})

test('a cached row no query vouches for is shown and revalidated', async t => {
  const { figbird, people } = createApp()
  await load(t, figbird.query(q.people.where({ status: 'active' })))
  // A realtime row outside every query stays in the entity cache unowned.
  await people.create({ id: 4, name: 'Edsger', status: 'archived' })
  await flushTasks()

  const detail = figbird.query(q.people.get(4))
  t.teardown(detail.subscribe(() => {}))
  t.like(detail.getSnapshot(), {
    status: 'success',
    isFetching: true,
    data: { id: 4, name: 'Edsger' },
  })

  await waitFor(() => !detail.getSnapshot().isFetching, 'the revalidation')
  t.is(people.counts.get, 1)
})

test('get(id) on a materialized service starts from the cache', async t => {
  const { figbird, people } = createApp()
  await load(t, figbird.query(q.people.all()))

  const detail = figbird.query(q.people.get(3))
  t.teardown(detail.subscribe(() => {}, { staleTime: 0 }))
  t.like(detail.getSnapshot(), { status: 'success', data: alan })

  await waitFor(() => !detail.getSnapshot().isFetching, 'the local revalidation')
  t.is(people.counts.get, 0, 'the complete local set answers the revalidation too')
})

test('a conditional get starts from the cache only when the cached row matches', async t => {
  const { figbird, people } = createApp()
  await load(t, figbird.query(q.people.limit(2)))

  const matching = figbird.query(q.people.get(1).where({ status: 'active' }))
  t.teardown(matching.subscribe(() => {}))
  t.like(matching.getSnapshot(), { status: 'success', data: ada })

  // A failing predicate is the server's error to report.
  const failing = figbird.query(q.people.get(2).where({ status: 'active' }))
  t.teardown(failing.subscribe(() => {}))
  t.is(failing.getSnapshot().status, 'loading')

  await waitFor(() => failing.getSnapshot().status !== 'loading', 'the server answer')
  t.is(people.counts.get, 1)
})

test('gets that do not read the entity cache still load from the server', async t => {
  const { figbird, people } = createApp()
  await load(t, figbird.query(q.people.limit(2)))

  const refs = [
    figbird.query(q.people.get(1).server()),
    figbird.query(q.people.get(1).snapshot()),
    figbird.query(q.people.get(1).where({ $select: ['id', 'name'] })),
    figbird.queryDesc(
      { serviceName: 'people', method: 'get', resourceId: 1 },
      { fetchPolicy: 'network-only' },
    ),
    figbird.queryDesc(
      { serviceName: 'people', method: 'get', resourceId: 1 },
      { realtime: 'refetch' },
    ),
  ]
  for (const ref of refs) {
    t.teardown(ref.subscribe(() => {}))
    t.is(ref.getSnapshot()?.status, 'loading')
  }

  await waitFor(() => refs.every(ref => ref.getSnapshot()?.status === 'success'), 'the gets')
  t.is(people.counts.get, refs.length)

  const skipped = figbird.queryDesc(
    { serviceName: 'people', method: 'get', resourceId: 1 },
    { skip: true },
  )
  t.teardown(skipped.subscribe(() => {}))
  t.like(skipped.getSnapshot(), { status: 'loading', isFetching: false })
})

test('a row only a $select list loaded is not a cached row', async t => {
  const { figbird, people } = createApp()
  await load(t, figbird.query(q.people.where({ $select: ['id', 'name'] })))

  const detail = figbird.query(q.people.get(1))
  t.teardown(detail.subscribe(() => {}))
  t.is(detail.getSnapshot().status, 'loading')

  await waitFor(() => detail.getSnapshot().status === 'success', 'the get')
  t.is(people.counts.get, 1)
})

test('a cache-seeded get follows a failed optimistic patch back', async t => {
  const { figbird, people } = createApp()
  await load(t, figbird.query(q.people.limit(2)))

  const gate = deferred<Person>()
  people.patch = (() => gate.promise) as never
  const patch = figbird.m.people.patch(1, { name: 'Optimistic' })

  const detail = figbird.query(q.people.get(1))
  t.teardown(detail.subscribe(() => {}))
  t.like(detail.getSnapshot(), { status: 'success', data: { name: 'Optimistic' } })

  gate.reject(new Error('rejected'))
  await t.throwsAsync(patch, { message: 'rejected' })
  await flushTasks()
  t.like(detail.getSnapshot(), { status: 'success', data: ada, error: null })
})

it('useQuery(get(id)) renders rows a list loaded without suspending', async t => {
  const { render, unmount, flush, $, $all } = dom()
  const { App, people } = createApp()
  let fallbacks = 0

  function Fallback() {
    fallbacks++
    return <span className='fallback'>loading</span>
  }

  function Label({ id }: { id: number }) {
    const person = useQuery(q.people.get(id))
    return <span className='label'>{person?.name}</span>
  }

  function List({ labels }: { labels: boolean }) {
    const list = useQuery(q.people.limit(2))
    return (
      <>
        <span className='count'>{list.length}</span>
        {labels && (
          <Suspense fallback={<Fallback />}>
            {Array.from({ length: 10 }, (_, index) => (
              <Label key={index} id={1} />
            ))}
            <Label id={2} />
          </Suspense>
        )}
      </>
    )
  }

  const tree = (labels: boolean) => (
    <App>
      <Suspense fallback={null}>
        <List labels={labels} />
      </Suspense>
    </App>
  )
  render(tree(false))
  await flush()
  t.is($('.count')?.innerHTML, '2')

  render(tree(true))
  t.deepEqual(
    $all('.label').map(label => label.innerHTML),
    [...Array.from({ length: 10 }, () => 'Ada'), 'Grace'],
    'the labels are in the first commit',
  )
  await flush()
  t.is(fallbacks, 0)
  t.is(people.counts.get, 0)

  unmount()
})

it('useGet returns a row useFind loaded on its first render', async t => {
  const { render, unmount, flush } = dom()
  const { App, people } = createApp()
  const renders: Array<{ status: string; name: string | undefined }> = []

  function Detail() {
    const person = useGet('people', 1)
    renders.push({ status: person.status, name: person.data?.name })
    return null
  }

  function List({ detail }: { detail: boolean }) {
    const list = useFind('people')
    return list.status === 'success' && detail ? <Detail /> : null
  }

  render(
    <App>
      <List detail={false} />
    </App>,
  )
  await flush()

  render(
    <App>
      <List detail />
    </App>,
  )
  await flush()
  t.deepEqual(renders[0], { status: 'success', name: 'Ada' })
  t.is(people.counts.get, 0)

  unmount()
})
