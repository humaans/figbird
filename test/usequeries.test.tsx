import { useLayoutEffect } from 'react'
import React from 'react'
import {
  createSchema,
  createHooks,
  defineQuery,
  service,
  useQueries,
  useQueryResults,
} from '../lib'
import { REACT_19, dom, it } from './dom.js'
import { createTestApp } from './helpers'
import { deferred } from './mutation-test-helpers'

interface Issue {
  id: number
  title: string
  status: string
}

interface User {
  id: number
  name: string
}

const schema = createSchema({
  services: {
    issues: service<{ item: Issue }>(),
    users: service<{ item: User }>(),
  },
})

function createApp() {
  return createTestApp(schema, {
    issues: {
      data: {
        1: { id: 1, title: 'First issue', status: 'open' },
        2: { id: 2, title: 'Second issue', status: 'closed' },
      },
    },
    users: {
      data: {
        1: { id: 1, name: 'Alice' },
        2: { id: 2, name: 'Bob' },
      },
    },
  })
}

class ErrorBoundary extends React.Component<
  { fallback: (err: Error) => React.ReactNode; children?: React.ReactNode },
  { error: Error | null }
> {
  override state = { error: null as Error | null }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  override render() {
    if (this.state.error) return this.props.fallback(this.state.error)
    return this.props.children
  }
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

it('useQueries: fetches all queries in parallel under a single suspension', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createApp()
  const openIssues = defineQuery(({ status }: { status: string }) =>
    figbird.q.issues.where({ status }),
  )
  const allUsers = defineQuery(() => figbird.q.users)

  const calls: string[] = []
  const response = deferred<void>()
  for (const name of ['issues', 'users'] as const) {
    const svc = feathers.service(name)
    const origFind = svc.find.bind(svc)
    svc.find = async (params: Parameters<typeof origFind>[0]) => {
      calls.push(name)
      await response.promise
      return origFind(params)
    }
  }

  const additional = Array.from({ length: 25 }, (_, index) =>
    figbird.q.issues.where({ status: `group-${index}` }),
  )

  function Dashboard() {
    const [issues, users] = useQueries([openIssues({ status: 'open' }), allUsers, ...additional])
    // Type-inference assertions — the tuple element types flow from each builder.
    const issueRows: Issue[] = issues
    const userRows: User[] = users
    return (
      <div className='dashboard'>
        <div className='issues'>{issueRows.map(i => i.title).join(',')}</div>
        <div className='users'>{userRows.map(u => u.name).join(',')}</div>
      </div>
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <Dashboard />
      </React.Suspense>
    </App>,
  )

  t.truthy($('.fallback'))

  await flush()
  t.deepEqual([...new Set(calls)].sort(), ['issues', 'users'], 'both fetches started in parallel')
  t.truthy($('.fallback'), 'still suspended while both are in flight')

  await flush(() => response.resolve())
  t.falsy($('.fallback'))
  t.is($('.issues')!.innerHTML, 'First issue,Second issue')
  t.is($('.users')!.innerHTML, 'Alice,Bob')
  t.is(
    calls.length,
    27,
    'a parallel read larger than the abandoned-read budget commits without refetching',
  )

  unmount()
})

it('useQueries: kit-bound variant works and an empty array resolves immediately', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App } = createApp()
  const hooks = createHooks(schema)

  function Dashboard() {
    const [issues] = hooks.useQueries([hooks.q.issues])
    const [issueResult] = hooks.useQueryResults([hooks.q.issues])
    const none = hooks.useQueries([])
    return (
      <div className='dashboard'>
        <div className='issues'>{issues.map(i => i.title).join(',')}</div>
        <div className='issue-results'>{issueResult.data.map(i => i.title).join(',')}</div>
        <div className='none'>{none.length}</div>
      </div>
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <Dashboard />
      </React.Suspense>
    </App>,
  )

  await flush(() => sleep(5))
  t.is($('.issues')!.innerHTML, 'First issue,Second issue')
  t.is($('.issue-results')!.innerHTML, 'First issue,Second issue')
  t.is($('.none')!.innerHTML, '0', 'an empty set never suspends')

  unmount()
})

it('useQueries: a cold error on any query throws to the ErrorBoundary', async t => {
  const caughtErrors: unknown[] = []
  const { render, unmount, flush, $ } = dom({
    onCaughtError: error => caughtErrors.push(error),
  })
  const { App, figbird, feathers } = createApp()

  feathers.service('issues').setDelay(20)
  feathers.service('users').find = () => Promise.reject(new Error('users are broken'))

  function Dashboard() {
    const [issues, users] = useQueries([figbird.q.issues, figbird.q.users])
    return (
      <div className='dashboard'>
        {issues.length},{users.length}
      </div>
    )
  }

  render(
    <App>
      <ErrorBoundary fallback={err => <div className='error'>{err.message}</div>}>
        <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
          <Dashboard />
        </React.Suspense>
      </ErrorBoundary>
    </App>,
  )

  await flush(() => sleep(10))
  // onCaughtError is a React 19 root option; the boundary assertions cover React 18.
  if (REACT_19) t.deepEqual(caughtErrors, [new Error('users are broken')])
  t.is($('.error')!.innerHTML, 'users are broken')
  t.falsy($('.dashboard'))

  await flush(() => sleep(30))
  t.true(
    figbird.inspect().every(row => row.subscriberCount === 0),
    'abandoned sibling refs release their internal query subscriptions after settling',
  )

  unmount()
})

it('useQueryResults: refetch on one element refetches only that query', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createApp()

  let refetchUsers: (() => void) | null = null

  function Dashboard() {
    const [issues, users] = useQueryResults([figbird.q.issues, figbird.q.users])
    useLayoutEffect(() => {
      refetchUsers = users.refetch
    })
    return (
      <div className='dashboard'>
        <div className='issues'>{issues.data.map(i => i.title).join(',')}</div>
        <div className='users'>{users.data.map(u => u.name).join(',')}</div>
      </div>
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <Dashboard />
      </React.Suspense>
    </App>,
  )
  await flush()

  t.is($('.users')!.innerHTML, 'Alice,Bob')

  // Rename Bob on the server, then refetch just the users element. The component
  // stays mounted (no re-suspend) and picks up the new value.
  feathers.service('users').patch(2, { name: 'Bobby' })
  await flush(() => refetchUsers!())

  t.falsy($('.fallback'))
  t.is($('.users')!.innerHTML, 'Alice,Bobby')

  unmount()
})

it('useQueries: warm cache renders synchronously without re-suspending', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird } = createApp()

  // Warm both queries via the non-React surface before the component mounts.
  figbird.query(figbird.q.issues).subscribe(() => {})
  figbird.query(figbird.q.users).subscribe(() => {})
  await flush()

  let sawFallback = false

  function Dashboard() {
    const [issues, users] = useQueries([figbird.q.issues, figbird.q.users])
    return (
      <div className='dashboard'>
        {issues.length},{users.length}
      </div>
    )
  }

  render(
    <App>
      <React.Suspense
        fallback={
          <Fallback
            onRender={() => {
              sawFallback = true
            }}
          />
        }
      >
        <Dashboard />
      </React.Suspense>
    </App>,
  )

  t.false(sawFallback, 'a warm set renders without ever showing the fallback')
  t.is($('.dashboard')!.innerHTML, '2,2')

  unmount()
})

it('useQueryResults: a paginated element widens with loadMore; siblings stay plain', async t => {
  const { render, unmount, flush, $ } = dom()
  // Inline index signature so the rows satisfy the mock's TestItem shape without
  // loosening the shared `Issue` interface the other tests type-assert against.
  const issueRows: Record<string, Issue & Record<string, unknown>> = {}
  for (let i = 1; i <= 5; i++) {
    issueRows[i] = { id: i, title: `Issue ${i}`, status: 'open' }
  }
  const { App, figbird } = createTestApp(
    schema,
    {
      issues: { data: issueRows },
      users: { data: { 1: { id: 1, name: 'Alice' }, 2: { id: 2, name: 'Bob' } } },
    },
    { queryAwareFind: true },
  )

  let loadMoreIssues: (() => void) | null = null
  let userHasLoadMore = true

  function Dashboard() {
    const [issues, users] = useQueryResults([
      figbird.q.issues.orderBy('id', 'asc').paginate({ pageSize: 2 }),
      figbird.q.users,
    ])
    useLayoutEffect(() => {
      loadMoreIssues = issues.loadMore
      userHasLoadMore = 'loadMore' in users
    })
    return (
      <div className='dashboard'>
        <div className='issues' data-has-more={String(issues.hasMore)}>
          {issues.data.map(i => i.title).join(',')}
        </div>
        <div className='users'>{users.data.map(u => u.name).join(',')}</div>
      </div>
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <Dashboard />
      </React.Suspense>
    </App>,
  )
  await flush()

  // Page 0 of issues and all users, both from the one suspension.
  t.is($('.issues')!.innerHTML, 'Issue 1,Issue 2')
  t.is($('.issues')!.getAttribute('data-has-more'), 'true')
  t.is($('.users')!.innerHTML, 'Alice,Bob')
  t.false(userHasLoadMore, 'the non-paginated element has no loadMore')

  // loadMore on the paginated element appends its next page without re-suspending;
  // the sibling users element is untouched.
  await flush(() => loadMoreIssues!())
  t.falsy($('.fallback'))
  t.is($('.issues')!.innerHTML, 'Issue 1,Issue 2,Issue 3,Issue 4')
  t.is($('.users')!.innerHTML, 'Alice,Bob')

  unmount()
})

function Fallback({ onRender }: { onRender: () => void }) {
  onRender()
  return <div className='fallback'>Loading...</div>
}

it('useQueries: duplicate refs recover cleanly on ErrorBoundary retry', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, feathers, figbird } = createApp()
  let attempts = 0
  const origGet = feathers.service('issues').get.bind(feathers.service('issues'))
  feathers.service('issues').get = (async (id: string | number) => {
    attempts++
    if (attempts === 1) throw new Error('first attempt failed')
    return origGet(id)
  }) as never

  let resetBoundary = () => {}
  class Boundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
    override state: { error: Error | null } = { error: null }
    static getDerivedStateFromError(error: Error) {
      return { error }
    }
    override render() {
      resetBoundary = () => this.setState({ error: null })
      if (this.state.error) return <div className='error'>{this.state.error.message}</div>
      return this.props.children
    }
  }

  function DuplicateRefs() {
    const [first, second] = useQueries([figbird.q.issues.get(1), figbird.q.issues.get(1)])
    return (
      <div className='ok'>
        {first?.title}:{second?.title}
      </div>
    )
  }

  // Keep the ref held via prepare so ErrorBoundary reset specifically exercises
  // retryColdStart() rather than creating a fresh ref after eviction.
  const prepared = figbird.prepare(figbird.q.issues.get(1))
  t.teardown(() => prepared.release())

  render(
    <App>
      <Boundary>
        <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
          <DuplicateRefs />
        </React.Suspense>
      </Boundary>
    </App>,
  )
  await flush()
  t.is($('.error')?.textContent, 'first attempt failed')

  await flush(() => resetBoundary())
  t.is($('.ok')?.textContent, 'First issue:First issue')
  t.is(attempts, 2)
  unmount()
})

it('useQueries: releases an unowned warm sibling when a cold sibling fails', async t => {
  const { render, unmount, flush, $ } = dom({ onCaughtError: () => {} })
  const { App, feathers, figbird } = createApp()

  // Warm issue 1 into QueryStore, then unmount its owner so the ref is unowned.
  const warmBuilder = figbird.q.issues.get(1)
  const warmUnsub = figbird.query(warmBuilder).subscribe(() => {})
  await flush()
  warmUnsub()
  await new Promise(resolve => setTimeout(resolve, 10))
  t.is(figbird.inspectRelational().length, 0)

  // Make issue 2 fail cold.
  const origGet = feathers.service('issues').get.bind(feathers.service('issues'))
  feathers.service('issues').get = (async (id: string | number) => {
    if (Number(id) === 2) throw new Error('sibling 2 failed')
    return origGet(id)
  }) as never

  class Boundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
    override state: { error: Error | null } = { error: null }
    static getDerivedStateFromError(error: Error) {
      return { error }
    }
    override render() {
      if (this.state.error) return <div className='error'>{this.state.error.message}</div>
      return this.props.children
    }
  }

  function Pair() {
    const [a, b] = useQueries([warmBuilder, figbird.q.issues.get(2)])
    return (
      <div className='ok'>
        {a?.title}:{b?.title}
      </div>
    )
  }

  render(
    <App>
      <Boundary>
        <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
          <Pair />
        </React.Suspense>
      </Boundary>
    </App>,
  )
  await flush()
  t.is($('.error')?.textContent, 'sibling 2 failed')

  // Wait past suspensePromiseAll's deferred release tick and confirm the unowned
  // warm sibling was cleaned up instead of staying subscribed with zero owners.
  await new Promise(resolve => setTimeout(resolve, 25))
  t.is(figbird.inspectRelational().length, 0)
  unmount()
})
