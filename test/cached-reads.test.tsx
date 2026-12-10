/**
 * A query whose rows the entity cache already holds starts from them: finds and gets
 * return the same full objects, so a row a list loaded is the row a get or a relation
 * would fetch. Such a query has no loading state and no Suspense fallback, and
 * `staleTime` decides whether it is revalidated in the background, as for any warm
 * query.
 */
import test from 'ava'
import { EventEmitter } from 'node:events'
import { Suspense } from 'react'
import { createHooks, createSchema, FeathersAdapter, Figbird, service } from '../lib'
import { TestClock, flushTasks } from './clock.js'
import { dom, it } from './dom.js'
import { createTestApp, mockFeathers, waitFor, type TestItem } from './helpers'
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

test('paged reads of a materialized service start from the local answer', async t => {
  const { figbird, people } = createApp()
  await load(t, figbird.query(q.people.all()))
  const names = (rows: Iterable<Person | undefined> | null | undefined) =>
    [...(rows ?? [])].map(person => person?.name)

  const paged = figbird.query(q.people.orderBy('name').paginate({ pageSize: 2 }))
  t.teardown(paged.subscribe(() => {}))
  t.is(paged.getSnapshot().status, 'success')
  t.deepEqual(names(paged.getSnapshot().data), ['Ada', 'Alan'])
  paged.loadMore()
  t.deepEqual(names(paged.getSnapshot().data), ['Ada', 'Alan', 'Grace'])

  const windowed = figbird.window(q.people.orderBy('name'), {
    pageSize: 2,
    preloadPages: 0,
    maxPages: 4,
  })
  const range = { start: 0, end: 3 }
  t.teardown(windowed.subscribe(() => {}, { range }))
  const visible = () => {
    const snapshot = windowed.getSnapshot(range)
    return [0, 1, 2].map(index => snapshot.data.get(index)?.name)
  }
  t.is(windowed.getSnapshot(range).status, 'success')
  t.deepEqual(visible(), ['Ada', 'Alan', 'Grace'])

  // Realtime keeps moving rows through pages that never had a request of their own.
  await people.create({ id: 4, name: 'Aaron', status: 'active', teamId: 1, managerId: null })
  await people.remove(3)
  await flushTasks()
  t.deepEqual(names(paged.getSnapshot().data), ['Aaron', 'Ada', 'Grace'])
  t.deepEqual(visible(), ['Aaron', 'Ada', 'Grace'])
  t.is(people.counts.find, 1, 'only the .all() itself was fetched')
})

test('a find on a materialized service starts from the local answer', async t => {
  const { figbird, teams } = createApp()
  await load(t, figbird.query(q.teams.all()))

  const named = figbird.query(q.teams.where({ name: 'Compilers' }).orderBy('name'))
  t.teardown(named.subscribe(() => {}))
  t.like(named.getSnapshot(), { status: 'success', isFetching: false, data: [compilers] })

  await flushTasks()
  t.is(teams.counts.find, 1, 'only the .all() itself was fetched')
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

test('get(id) of a row a filtered .all() holds needs no request, however old', async t => {
  const clock = new TestClock()
  const { figbird, people } = createApp(clock)
  await load(t, figbird.query(q.people.where({ status: 'active' }).all()))

  // Realtime keeps every row of a complete list current, so age is no reason to ask.
  await clock.advance(10 * 60_000)
  const detail = figbird.query(q.people.get(3))
  t.teardown(detail.subscribe(() => {}))
  t.like(detail.getSnapshot(), { status: 'success', data: alan })
  await flushTasks()
  t.like(detail.getSnapshot(), { isFetching: false, data: alan })
  t.is(people.counts.get, 0)

  // A row outside the list's filter is not vouched for.
  const outside = figbird.query(q.people.get(2))
  t.teardown(outside.subscribe(() => {}))
  await waitFor(() => outside.getSnapshot().status === 'success', 'the row outside the list')
  t.is(people.counts.get, 1)
})

test('a find that narrows a filtered .all() is answered from it', async t => {
  const { figbird, people } = createApp()
  await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  const finds = people.counts.find

  const team = figbird.query(q.people.where({ status: 'active', teamId: 2 }).orderBy('id').all())
  t.teardown(team.subscribe(() => {}))
  t.like(team.getSnapshot(), { status: 'success', isFetching: false, data: [alan] })
  const page = figbird.query(q.people.where({ status: 'active' }).orderBy('name', 'desc').limit(1))
  t.teardown(page.subscribe(() => {}))
  t.like(page.getSnapshot(), { status: 'success', isFetching: false, data: [alan] })
  await flushTasks()
  t.is(people.counts.find, finds)

  // Realtime changes reach the narrower find through the list, with no request.
  const edsger: Person = { id: 4, name: 'Edsger', status: 'active', teamId: 2, managerId: 1 }
  await people.create(edsger)
  await people.patch(3, { status: 'archived' })
  await waitFor(() => team.getSnapshot().data?.[0]?.id === 4, 'the realtime changes')
  t.like(team.getSnapshot().data, [edsger])
  t.is(people.counts.find, finds)
})

test("a find that keeps some of a filtered .all() list's values is answered from it", async t => {
  const { figbird, people } = createApp()
  await load(t, figbird.query(q.people.where({ status: { $in: ['active', 'archived'] } }).all()))
  const finds = people.counts.find

  for (const [filter, expected] of [
    [{ status: 'archived' }, [grace]],
    [{ status: { $in: ['active'] } }, [ada, alan]],
    [{ status: { $in: ['archived', 'active'] }, teamId: 2 }, [alan]],
  ] as const) {
    const ref = figbird.query(q.people.where(filter).all())
    t.teardown(ref.subscribe(() => {}))
    t.like(ref.getSnapshot(), { status: 'success', data: expected }, JSON.stringify(filter))
  }

  // A value outside the list's is not narrower, so the server is asked.
  const wider = figbird.query(q.people.where({ status: { $in: ['active', 'invited'] } }).all())
  t.teardown(wider.subscribe(() => {}))
  t.is(wider.getSnapshot().status, 'loading')
  await flushTasks()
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

test('a find answered from a filtered .all() follows it when it refetches', async t => {
  const { figbird, people } = createApp()
  const active = await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  const team = await load(
    t,
    figbird.query(q.people.where({ status: 'active', teamId: 1 }).orderBy('id').all()),
  )
  t.deepEqual(team.getSnapshot().data, [ada])
  const finds = people.counts.find

  // A change no event announced, such as one made while disconnected.
  people.data[3] = { ...alan, teamId: 1 }
  figbird.refetch('people')
  await waitFor(() => team.getSnapshot().data?.length === 2, 'the refetched list')
  t.deepEqual(team.getSnapshot().data, [ada, { ...alan, teamId: 1 }])
  await flushTasks()
  t.is(people.counts.find, finds + 1, 'the narrower list waits for the list it narrows')

  // A row deleted with no event is simply missing from the list's response, so only
  // recomputing from the list's new rows drops it when the list alone refetches.
  delete people.data[3]
  active.refetch()
  await waitFor(() => team.getSnapshot().data?.length === 1, 'the deleted row to go')
  t.deepEqual(team.getSnapshot().data, [ada])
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

test('a row a filtered .all() dropped is not served from another list holding it', async t => {
  const { figbird, people } = createApp()
  const active = await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  const team = await load(t, figbird.query(q.people.where({ teamId: 2 }).all()))
  const detail = await load(t, figbird.query(q.people.get(3)))
  t.is(people.counts.get, 0)

  // Alan is archived with no event: still in his team's list, gone from the active one.
  people.data[3] = { ...alan, status: 'archived' }
  active.refetch()
  await waitFor(
    () =>
      detail.getSnapshot().data?.status === 'archived' &&
      !team.getSnapshot().isFetching &&
      !detail.getSnapshot().isFetching,
    'the get to follow the server',
  )
  t.like(team.getSnapshot().data, [{ id: 3, status: 'archived' }])
})

test('a $select response does not make a dropped row trusted again', async t => {
  const { figbird, people } = createApp()
  const active = await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  await load(t, figbird.query(q.people.where({ teamId: 2 }).all()))

  // Hold the team list's own refetch, so only the projection reaches the server.
  const release = deferred<void>()
  const find = people.find.bind(people)
  people.find = async (params: { query?: Record<string, unknown> }) => {
    if (params?.query?.teamId === 2 && !params.query.$select) await release.promise
    return find(params)
  }
  t.teardown(() => release.resolve())

  people.data[3] = { ...alan, status: 'archived' }
  active.refetch()
  await waitFor(() => !active.getSnapshot().isFetching, 'the list refetch')
  await load(t, figbird.query(q.people.get(3).where({ $select: ['id', 'name'] })))

  // The get waits for the team list, which still holds the row, to answer it.
  const detail = await load(t, figbird.query(q.people.get(3)))
  release.resolve()
  await waitFor(
    () => (detail.getSnapshot().data as { status?: string } | null)?.status === 'archived',
    'the get to follow the server',
  )
  t.pass()
})

test('a snapshot is not refetched when a list it could be answered from refetches', async t => {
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

test('reads answered from a filtered .all() ask the server when its reconnect refetch fails', async t => {
  const feathers = mockFeathers(
    { people: { data: { 1: ada, 2: grace, 3: alan } } },
    { queryAwareFind: true },
  )
  const io = new EventEmitter()
  ;(feathers as unknown as { io: EventEmitter }).io = io
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    eventBatchInterval: 0,
    reconcileCooldown: 0,
    reconnectJitter: 0,
    retry: false,
  })
  t.teardown(() => figbird.dispose())
  const people = feathers.service('people')
  await load(t, figbird.query(q.people.where({ status: 'active' }).all()))
  const team = await load(
    t,
    figbird.query(q.people.where({ status: 'active', teamId: 2 }).orderBy('id').all()),
  )
  const detail = await load(t, figbird.query(q.people.get(3)))
  t.is(people.counts.get, 0)

  // Missed while disconnected; then the list's own refetch fails.
  people.data[3] = { ...alan, name: 'Alan T.' }
  const find = people.find.bind(people)
  let failed = false
  people.find = async (params: { query?: Record<string, unknown> }) => {
    const query = params?.query ?? {}
    if (!failed && query.status === 'active' && query.teamId === undefined) {
      failed = true
      throw new Error('offline')
    }
    return find(params)
  }
  io.emit('reconnect')
  await waitFor(
    () =>
      detail.getSnapshot().data?.name === 'Alan T.' &&
      team.getSnapshot().data?.[0]?.name === 'Alan T.',
    'the reads to follow the server',
  )
  // The get waited for the narrower list's own refetch rather than asking too.
  t.is(people.counts.get, 0)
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
  const firstByName = figbird.query(q.teams.orderBy('name').limit(1))
  t.teardown(firstByName.subscribe(() => {}))
  t.deepEqual(
    firstByName.getSnapshot().data?.map(team => team.name),
    ['Compilers'],
  )

  patchGate.reject(new Error('rejected'))
  createGate.reject(new Error('rejected'))
  await t.throwsAsync(patch, { message: 'rejected' })
  await t.throwsAsync(create, { message: 'rejected' })
  await flushTasks()
  t.deepEqual(pinned.getSnapshot().data, [engines])
  t.deepEqual(firstByName.getSnapshot().data, [compilers])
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
