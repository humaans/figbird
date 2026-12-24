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
  teamId: number
  managerId: number | null
}

interface Team extends TestItem {
  id: number
  name: string
}

const schema = createSchema({
  services: {
    people: service<{ item: Person }>(),
    teams: service<{ item: Team }>(),
  },
  relationships: {
    people: ({ one }) => ({
      manager: one({ sourceField: 'managerId', destService: 'people', destField: 'id' }),
      team: one({ sourceField: 'teamId', destService: 'teams', destField: 'id' }),
    }),
    teams: ({ many }) => ({
      members: many({ sourceField: 'id', destService: 'people', destField: 'teamId' }),
    }),
  },
})

const { q, useQuery, useFind, useGet } = createHooks(schema)

const ada: Person = { id: 1, name: 'Ada', status: 'active', teamId: 1, managerId: null }
const grace: Person = { id: 2, name: 'Grace', status: 'archived', teamId: 1, managerId: 1 }
const alan: Person = { id: 3, name: 'Alan', status: 'active', teamId: 2, managerId: 1 }
const engines: Team = { id: 1, name: 'Engines' }
const compilers: Team = { id: 2, name: 'Compilers' }

function createApp(clock?: TestClock) {
  const app = createTestApp(
    schema,
    {
      people: { data: { 1: ada, 2: grace, 3: alan } },
      teams: { data: { 1: engines, 2: compilers } },
    },
    { queryAwareFind: true, ...(clock ? { clock } : {}) },
  )
  return { ...app, people: app.feathers.service('people'), teams: app.feathers.service('teams') }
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
  await people.create({ id: 4, name: 'Edsger', status: 'archived', teamId: 2, managerId: 1 })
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

test('a snapshot does not vouch for the rows it loaded', async t => {
  const { figbird, people } = createApp()
  // A snapshot is not reconciled after missed events, so its row may be out of date.
  await load(t, figbird.query(q.people.limit(2).snapshot()))

  const detail = figbird.query(q.people.get(1))
  t.teardown(detail.subscribe(() => {}))
  t.like(detail.getSnapshot(), { status: 'success', isFetching: true, data: { id: 1 } })

  await waitFor(() => !detail.getSnapshot().isFetching, 'the revalidation')
  t.is(people.counts.get, 1)
})

test('a cache-first read skips the request only for a row a query vouches for', async t => {
  const { figbird, people } = createApp()
  await load(t, figbird.query(q.people.where({ status: 'active' })))
  await people.create({ id: 4, name: 'Edsger', status: 'archived', teamId: 2, managerId: 1 })
  await flushTasks()
  const cacheFirst = (resourceId: number) =>
    figbird.queryDesc(
      { serviceName: 'people', method: 'get', resourceId },
      { fetchPolicy: 'cache-first' },
    )

  const vouched = cacheFirst(1)
  t.teardown(vouched.subscribe(() => {}))
  t.like(vouched.getSnapshot(), { status: 'success', isFetching: false, data: ada })

  // No query fetched person 4, so the row still owes the fetch every new query makes.
  const unvouched = cacheFirst(4)
  t.teardown(unvouched.subscribe(() => {}))
  t.like(unvouched.getSnapshot(), { status: 'success', isFetching: true, data: { id: 4 } })

  await waitFor(() => !unvouched.getSnapshot()?.isFetching, 'the first fetch')
  t.is(people.counts.get, 1)
})

test('a get with parameters needs its own answer even when cached fields match', async t => {
  const { figbird, people } = createApp()
  await load(t, figbird.query(q.people.limit(2)))

  const matching = figbird.query(q.people.get(1).where({ status: 'active' }))
  t.teardown(matching.subscribe(() => {}))
  t.is(matching.getSnapshot().status, 'loading')

  const failing = figbird.query(q.people.get(2).where({ status: 'active' }))
  t.teardown(failing.subscribe(() => {}))
  t.is(failing.getSnapshot().status, 'loading')

  await Promise.all([matching.suspensePromise(), failing.suspensePromise()])
  t.is(people.counts.get, 2)
  t.deepEqual(matching.getSnapshot().data, ada)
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

test('cache-seeded reads end on the row a successful mutation returns', async t => {
  const { figbird, people } = createApp()
  await load(t, figbird.query(q.people.limit(2)))

  const gate = deferred<Person>()
  people.patch = (() => gate.promise) as never
  const patch = figbird.m.people.patch(1, { name: 'Optimistic' })

  const detail = figbird.query(q.people.get(1))
  t.teardown(detail.subscribe(() => {}))
  const pinned = figbird.query(
    q.people
      .where({ id: { $in: [1, 2] } })
      .orderBy('id')
      .all(),
  )
  t.teardown(pinned.subscribe(() => {}))
  t.like(detail.getSnapshot(), { status: 'success', data: { name: 'Optimistic' } })
  t.like(pinned.getSnapshot(), { status: 'success', data: [{ name: 'Optimistic' }, grace] })

  // The server stores another value than the optimistic one.
  const stored = { ...ada, name: 'Ada Lovelace' }
  gate.resolve(stored)
  await patch
  await flushTasks()
  t.like(detail.getSnapshot(), { status: 'success', data: stored })
  t.like(pinned.getSnapshot(), { status: 'success', data: [stored, grace] })
  t.is(people.counts.get, 0)
})

test('a relation to rows other queries loaded needs no request', async t => {
  const { figbird, people, teams } = createApp()
  await load(t, figbird.query(q.people.limit(2)))
  await load(t, figbird.query(q.teams.where({ name: 'Engines' })))
  const finds = { people: people.counts.find, teams: teams.counts.find }

  const detail = figbird.query(q.people.get(2).related('manager').related('team'))
  t.teardown(detail.subscribe(() => {}))
  t.like(detail.getSnapshot(), {
    status: 'success',
    isFetching: false,
    data: { ...grace, manager: ada, team: engines },
  })

  await flushTasks()
  t.is(people.counts.get, 0)
  t.deepEqual({ people: people.counts.find, teams: teams.counts.find }, finds)
})

test('a relation to a row nothing loaded still fetches it', async t => {
  const { figbird, teams } = createApp()
  await load(t, figbird.query(q.people.all()))
  await load(t, figbird.query(q.teams.where({ name: 'Engines' })))
  const finds = teams.counts.find

  // Alan's team is not cached, and a missing row may not exist at all.
  const detail = figbird.query(q.people.get(3).related('team'))
  t.teardown(detail.subscribe(() => {}))
  t.is(detail.getSnapshot().status, 'loading')

  await waitFor(() => detail.getSnapshot().status === 'success', 'the team')
  t.like(detail.getSnapshot().data, { team: compilers })
  t.is(teams.counts.find, finds + 1)
})

test('a many relation still asks the server which rows belong', async t => {
  const { figbird, people } = createApp()
  // Every member is cached, but nothing says the cache holds all of them.
  await load(t, figbird.query(q.people.limit(3)))
  await load(t, figbird.query(q.teams.limit(2)))
  const finds = people.counts.find

  const detail = figbird.query(q.teams.get(1).related('members'))
  t.teardown(detail.subscribe(() => {}))
  t.is(detail.getSnapshot().status, 'loading')

  await waitFor(() => detail.getSnapshot().status === 'success', 'the members')
  t.is(people.counts.find, finds + 1)
})

test('a find that drops or changes a condition of a filtered .all() still fetches', async t => {
  const { figbird, people } = createApp()
  await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  const finds = people.counts.find

  for (const query of [
    q.people.where({ teamId: 1 }).all(),
    q.people.where({ status: 'archived', teamId: 1 }).all(),
  ]) {
    const ref = figbird.query(query)
    t.teardown(ref.subscribe(() => {}))
  }
  await flushTasks()
  t.is(people.counts.find, finds + 2)
})

test('a get answered from a filtered .all() asks the server for a row the list dropped', async t => {
  const { figbird, people } = createApp()
  const active = await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  const detail = await load(t, figbird.query(q.people.get(3)))
  t.is(people.counts.get, 0)

  // Alan leaves the list's filter with no event, as while disconnected. The list's
  // response will not include him, so only the server can show the change.
  people.data[3] = { ...alan, status: 'archived' }
  figbird.refetch('people')
  await waitFor(
    () => !active.getSnapshot().isFetching && !detail.getSnapshot().isFetching,
    'the refetches',
  )
  t.like(detail.getSnapshot().data, { status: 'archived' })
  t.is(people.counts.get, 1)
})

test('a get created before its filtered .all() also asks the server for a dropped row', async t => {
  const { figbird, people } = createApp()
  // The get refetches first, from the list's old row, before the list's own refetch.
  const detail = await load(t, figbird.query(q.people.get(3)))
  const active = await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  const gets = people.counts.get

  people.data[3] = { ...alan, status: 'archived' }
  figbird.refetch('people')
  await waitFor(
    () =>
      !active.getSnapshot().isFetching &&
      !detail.getSnapshot().isFetching &&
      detail.getSnapshot().data?.status === 'archived',
    'the get to follow the server',
  )
  t.is(people.counts.get, gets + 1)
})

test('a prepared list warms its own readers and gets, while a plain find has its own membership', async t => {
  const { figbird, people } = createApp()
  t.teardown(() => figbird.dispose())
  const prepared = figbird.prepare(q.people.all())
  t.teardown(prepared.release)
  await prepared.promise
  await load(t, figbird.query(q.people.all()))
  await load(t, figbird.query(q.people.get(1)))
  t.is(people.counts.find, 1)
  t.is(people.counts.get, 0)
  await load(t, figbird.query(q.people))
  t.is(people.counts.find, 2)
})

test('snapshots ignore events until they are opened again after going stale', async t => {
  const clock = new TestClock()
  const { figbird, people } = createApp(clock)
  t.teardown(() => figbird.dispose())
  const frozen = figbird.query(q.people.where({ id: 1 }).snapshot())
  const release = frozen.subscribe(() => {})
  await clock.advance(0)
  const before = frozen.getSnapshot().data
  const changed = { ...ada, name: 'Ada L.' }
  people.data[1] = changed
  people.emit('patched', changed)
  await clock.advance(301_000)
  t.is(frozen.getSnapshot().data, before)
  t.is(people.counts.find, 1)
  const second = frozen.subscribe(() => {}, { staleTime: 0 })
  await clock.advance(0)
  t.is(people.counts.find, 1, 'a second reader shares the snapshot on screen')

  release()
  second()
  await clock.advance(0)
  t.teardown(frozen.subscribe(() => {}))
  await clock.advance(0)
  t.is(people.counts.find, 2)
  t.deepEqual(frozen.getSnapshot().data, [changed])
})

test('a sibling list refetch leaves a snapshot alone', async t => {
  const { figbird, people } = createApp()
  const active = await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  const frozen = await load(
    t,
    figbird.query(q.people.where({ status: 'active', teamId: 2 }).all().snapshot()),
  )
  const before = frozen.getSnapshot().data
  const finds = people.counts.find

  people.data[3] = { ...alan, name: 'Alan T.' }
  active.refetch()
  await waitFor(() => !active.getSnapshot().isFetching, 'the list refetch')
  await flushTasks()
  t.is(people.counts.find, finds + 1, 'only the list itself was refetched')
  t.is(frozen.getSnapshot().data, before)
})

test('a find pinned to ids is as fresh as its oldest row', async t => {
  const clock = new TestClock()
  const { figbird, teams } = createApp(clock)
  await load(t, figbird.query(q.teams.where({ name: 'Engines' })))
  await clock.advance(40_000)
  await load(t, figbird.query(q.teams.where({ name: 'Compilers' })))
  const finds = teams.counts.find
  const both = () => q.teams.where({ id: { $in: [1, 2] } }).all()

  await clock.advance(10_000)
  const fresh = figbird.query(both().orderBy('id'))
  t.teardown(fresh.subscribe(() => {}, { staleTime: 60_000 }))
  t.like(fresh.getSnapshot(), {
    status: 'success',
    isFetching: false,
    data: [engines, compilers],
  })

  await clock.advance(20_000)
  const stale = figbird.query(both().orderBy('id', 'desc'))
  t.teardown(stale.subscribe(() => {}, { staleTime: 60_000 }))
  t.like(
    stale.getSnapshot(),
    { status: 'success', isFetching: true, data: [compilers, engines] },
    'stale rows are shown while they revalidate',
  )

  await flushTasks()
  t.is(teams.counts.find, finds + 1, 'only the stale find was fetched')
})

test('a find pinned to ids starts from the cache only when its answer is knowable', async t => {
  const { figbird, teams } = createApp()
  await load(t, figbird.query(q.teams.limit(2)))
  const finds = teams.counts.find
  const pinned = () => q.teams.where({ id: { $in: [1, 2] } })

  // An `.all()` holds the same rows in any order, so it needs no sort.
  const unsorted = figbird.query(pinned().all())
  t.teardown(unsorted.subscribe(() => {}))
  t.like(unsorted.getSnapshot(), { status: 'success', data: [engines, compilers] })

  const refs = [
    // The server may cap a page that is not drained.
    figbird.query(pinned().orderBy('id')),
    // Team 3 is not cached.
    figbird.query(
      q.teams
        .where({ id: { $in: [1, 3] } })
        .orderBy('id')
        .all(),
    ),
    // `name` is not what the cache is keyed by, so it cannot say these are all the rows.
    figbird.query(
      q.teams
        .where({ name: { $in: ['Engines'] } })
        .orderBy('id')
        .all(),
    ),
    // The rows are cached under numeric ids, which the query's own filter would not match.
    figbird.query(
      q.teams
        .where({ id: { $in: ['1', '2'] } } as never)
        .orderBy('id')
        .all(),
    ),
    // The rows are cached by `id`, so the cache cannot find rows by another id-like field.
    figbird.query(
      q.teams
        .where({ _id: { $in: [1, 2] } } as never)
        .orderBy('id')
        .all(),
    ),
  ]
  for (const ref of refs) {
    t.teardown(ref.subscribe(() => {}))
    t.is(ref.getSnapshot().status, 'loading')
  }

  await waitFor(() => refs.every(ref => ref.getSnapshot().status === 'success'), 'the finds')
  t.is(teams.counts.find, finds + refs.length)

  // Further filters only narrow the pinned rows.
  const narrowed = figbird.query(pinned().where({ name: 'Compilers' }).orderBy('id').all())
  t.teardown(narrowed.subscribe(() => {}))
  t.like(narrowed.getSnapshot(), { status: 'success', data: [compilers] })

  // No ids ask for no rows: a complete answer, with nothing left to fetch.
  const none = figbird.query(
    q.teams
      .where({ id: { $in: [] } })
      .orderBy('id')
      .all(),
  )
  t.teardown(none.subscribe(() => {}))
  t.like(none.getSnapshot(), { status: 'success', isFetching: false, data: [] })
  await flushTasks()
  t.is(teams.counts.find, finds + refs.length)
})

test('cache-seeded finds follow a failed optimistic mutation back', async t => {
  const { figbird, teams } = createApp()
  await load(t, figbird.query(q.teams.all()))

  const patchGate = deferred<Team>()
  teams.patch = (() => patchGate.promise) as never
  const patch = figbird.m.teams.patch(1, { name: 'Optimistic' })
  const createGate = deferred<Team>()
  teams.create = (() => createGate.promise) as never
  const create = figbird.m.teams.create({ id: 3, name: 'Doomed' })

  const pinned = figbird.query(
    q.teams
      .where({ id: { $in: [1, 3] } })
      .orderBy('id')
      .all(),
  )
  t.teardown(pinned.subscribe(() => {}))
  t.deepEqual(
    pinned.getSnapshot().data?.map(team => team.name),
    ['Optimistic', 'Doomed'],
  )
  patchGate.reject(new Error('rejected'))
  createGate.reject(new Error('rejected'))
  await t.throwsAsync(patch, { message: 'rejected' })
  await t.throwsAsync(create, { message: 'rejected' })
  await flushTasks()
  t.deepEqual(pinned.getSnapshot().data, [engines])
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

it('useQuery renders a detail with relations to cached rows without suspending', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, people, teams } = createApp()
  let fallbacks = 0

  function Fallback() {
    fallbacks++
    return <span className='fallback'>loading</span>
  }

  function Detail() {
    const person = useQuery(q.people.get(2).related('manager').related('team'))
    const names = [person?.name, person?.manager?.name, person?.team?.name]
    return <span className='detail'>{names.join(' / ')}</span>
  }

  function List({ detail }: { detail: boolean }) {
    const list = useQuery(q.people.limit(2).related('team'))
    return (
      <>
        <span className='count'>{list.length}</span>
        {detail && (
          <Suspense fallback={<Fallback />}>
            <Detail />
          </Suspense>
        )}
      </>
    )
  }

  const tree = (detail: boolean) => (
    <App>
      <Suspense fallback={null}>
        <List detail={detail} />
      </Suspense>
    </App>
  )
  render(tree(false))
  await flush()
  t.is($('.count')?.innerHTML, '2')
  const finds = { people: people.counts.find, teams: teams.counts.find }

  render(tree(true))
  t.is($('.detail')?.textContent, 'Grace / Ada / Engines', 'the detail is in the first commit')
  await flush()
  t.is(fallbacks, 0)
  t.is(people.counts.get, 0)
  t.deepEqual({ people: people.counts.find, teams: teams.counts.find }, finds)

  unmount()
})
