import { useLayoutEffect } from 'react'
import test from 'ava'
import React from 'react'
import { createSchema, service, useQuery, useQueryResult } from '../lib'
import { dom, it } from './dom.js'
import { createTestApp } from './helpers'

// ============================================================================
// Test types & schema
// ============================================================================

interface Issue {
  id: number
  title: string
  status: 'open' | 'closed'
  rank: number
  [key: string]: unknown
}

interface IssueService {
  item: Issue
}

interface Comment {
  id: number
  issueId: number
  body: string
  [key: string]: unknown
}

interface CommentService {
  item: Comment
}

const paginateSchema = createSchema({
  services: {
    issues: service<IssueService>(),
    comments: service<CommentService>(),
  },
  relationships: {
    issues: ({ many: manyRel }) => ({
      comments: manyRel({
        sourceField: 'id',
        destService: 'comments',
        destField: 'issueId',
      }),
    }),
  },
})

function makeIssues(n: number): Record<string, Issue> {
  const data: Record<string, Issue> = {}
  for (let i = 1; i <= n; i++) {
    data[i] = {
      id: i,
      title: `Issue ${i}`,
      status: i % 2 === 0 ? 'closed' : 'open',
      rank: i,
    }
  }
  return data
}

function makeComments(forIssueIds: number[]): Record<string, Comment> {
  const data: Record<string, Comment> = {}
  let id = 0
  for (const issueId of forIssueIds) {
    id++
    data[id] = { id, issueId, body: `Comment for issue ${issueId}` }
  }
  return data
}

interface PaginateAppOptions {
  totalIssues?: number
  skipTotal?: boolean
}

function createPaginateApp(opts: PaginateAppOptions = {}) {
  const totalIssues = opts.totalIssues ?? 10
  const { App, figbird, feathers } = createTestApp(
    paginateSchema,
    {
      issues: { data: makeIssues(totalIssues) },
      comments: {
        data: makeComments(Array.from({ length: totalIssues }, (_, i) => i + 1)),
      },
    },
    { queryAwareFind: true, ...(opts.skipTotal ? { skipTotal: true } : {}) },
  )

  return { App, figbird, feathers, issuesService: feathers.service('issues') }
}

// ============================================================================
// QueryBuilder unit tests
// ============================================================================

test('QueryBuilder.paginate: sets kind=paginate, pageSize, includeTotal in AST', t => {
  const { figbird } = createPaginateApp()
  const ast = figbird.q.issues.paginate({ pageSize: 4, includeTotal: true }).toAST()
  if (ast.kind !== 'paginate') return t.fail('Expected a paginated AST')
  t.is(ast.pageSize, 4)
  t.is(ast.includeTotal, true)
  t.is(ast.cardinality, 'many')
})

test('QueryBuilder.paginate: includeTotal defaults to false', t => {
  const { figbird } = createPaginateApp()
  const ast = figbird.q.issues.paginate({ pageSize: 4 }).toAST()
  if (ast.kind !== 'paginate') return t.fail('Expected a paginated AST')
  t.is(ast.pageSize, 4)
  t.is(ast.includeTotal, false)
})

test('QueryBuilder.paginate: requires a positive integer pageSize', t => {
  const { figbird } = createPaginateApp()
  t.throws(() => figbird.q.issues.paginate({ pageSize: 0 }), { message: /pageSize/i })
  t.throws(() => figbird.q.issues.paginate({ pageSize: -3 }), { message: /pageSize/i })
  t.throws(() => figbird.q.issues.paginate({ pageSize: 1.5 }), { message: /pageSize/i })
})

test('QueryBuilder.paginate: composes with where and orderBy before paginate', t => {
  const { figbird } = createPaginateApp()
  const ast = figbird.q.issues
    .where({ status: 'open' })
    .orderBy('rank', 'desc')
    .paginate({ pageSize: 5 })
    .toAST()
  if (ast.kind !== 'paginate') return t.fail('Expected a paginated AST')
  t.is(ast.pageSize, 5)
  t.deepEqual(ast.query, { status: 'open', $sort: { rank: -1 } })
})

test('QueryBuilder.paginate: hash differs by pageSize and includeTotal', t => {
  const { figbird } = createPaginateApp()
  const a = figbird.q.issues.paginate({ pageSize: 4 })
  const b = figbird.q.issues.paginate({ pageSize: 5 })
  const c = figbird.q.issues.paginate({ pageSize: 4, includeTotal: true })
  t.not(a.hash(), b.hash(), 'pageSize must affect hash')
  t.not(a.hash(), c.hash(), 'includeTotal must affect hash')
})

// ============================================================================
// Hook integration tests
// ============================================================================

it('useQueryResult + paginate: first page renders, hasMore reflects whether the server returned a full page', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird } = createPaginateApp({ totalIssues: 7 })

  function IssueList() {
    const { data, hasMore, isLoadingMore } = useQueryResult(
      figbird.q.issues.orderBy('rank', 'asc').paginate({ pageSize: 3 }),
    )
    return (
      <div
        className='issues'
        data-titles={data.map(i => i.title).join(',')}
        data-has-more={String(hasMore)}
        data-loading-more={String(isLoadingMore)}
      />
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>...</div>}>
        <IssueList />
      </React.Suspense>
    </App>,
  )

  await flush()

  t.is($('.issues')!.getAttribute('data-titles'), 'Issue 1,Issue 2,Issue 3')
  t.is($('.issues')!.getAttribute('data-has-more'), 'true')
  t.is($('.issues')!.getAttribute('data-loading-more'), 'false')

  unmount()
})

it('useQueryResult + paginate: loadMore appends the next page and flips hasMore false on partial page', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird } = createPaginateApp({ totalIssues: 7 })

  let loadMoreFn: (() => void) | null = null

  function IssueList() {
    const { data, hasMore, loadMore } = useQueryResult(
      figbird.q.issues.orderBy('rank', 'asc').paginate({ pageSize: 3 }),
    )
    useLayoutEffect(() => {
      loadMoreFn = loadMore
    })
    return (
      <div
        className='issues'
        data-count={String(data.length)}
        data-titles={data.map(i => i.title).join(',')}
        data-has-more={String(hasMore)}
      />
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>...</div>}>
        <IssueList />
      </React.Suspense>
    </App>,
  )

  await flush()

  // Page 0: 1, 2, 3 — full, hasMore truthy
  t.is($('.issues')!.getAttribute('data-count'), '3')
  t.is($('.issues')!.getAttribute('data-has-more'), 'true')

  // Page 1: 4, 5, 6 — full, still hasMore
  await flush(() => {
    loadMoreFn!()
  })
  t.is($('.issues')!.getAttribute('data-titles'), 'Issue 1,Issue 2,Issue 3,Issue 4,Issue 5,Issue 6')
  t.is($('.issues')!.getAttribute('data-has-more'), 'true')

  // Page 2: 7 only — partial, hasMore must flip to false
  await flush(() => {
    loadMoreFn!()
  })
  t.is(
    $('.issues')!.getAttribute('data-titles'),
    'Issue 1,Issue 2,Issue 3,Issue 4,Issue 5,Issue 6,Issue 7',
  )
  t.is($('.issues')!.getAttribute('data-has-more'), 'false')

  unmount()
})

it('useQueryResult + paginate: a server page-size cap still pages past the capped page', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, issuesService } = createPaginateApp({ totalIssues: 5 })
  // Like Feathers' paginate.max: the server serves at most 2 rows per page and
  // reports that effective limit, whatever $limit the client asked for.
  const find = issuesService.find.bind(issuesService)
  issuesService.find = ((params: { query?: Record<string, unknown> } = {}) =>
    find({ ...params, query: { ...params.query, $limit: 2 } })) as never

  let loadMoreFn: (() => void) | null = null
  function IssueList() {
    const { data, hasMore, loadMore } = useQueryResult(
      figbird.q.issues.orderBy('rank', 'asc').paginate({ pageSize: 3 }),
    )
    useLayoutEffect(() => {
      loadMoreFn = loadMore
    })
    return (
      <div
        className='issues'
        data-titles={data.map(i => i.title).join(',')}
        data-has-more={String(hasMore)}
      />
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>...</div>}>
        <IssueList />
      </React.Suspense>
    </App>,
  )
  await flush()
  t.is($('.issues')!.getAttribute('data-titles'), 'Issue 1,Issue 2')
  t.is($('.issues')!.getAttribute('data-has-more'), 'true')

  await flush(() => {
    loadMoreFn!()
  })
  t.is($('.issues')!.getAttribute('data-titles'), 'Issue 1,Issue 2,Issue 3,Issue 4')
  t.is($('.issues')!.getAttribute('data-has-more'), 'true')

  // Capped pages are full at the cap: a row sorting past them belongs to a later
  // page, not appended to every loaded one.
  await flush(async () => {
    await issuesService.create({ id: 99, title: 'Late', status: 'open', rank: 100 })
  })
  t.is($('.issues')!.getAttribute('data-titles'), 'Issue 1,Issue 2,Issue 3,Issue 4')

  await flush(() => {
    loadMoreFn!()
  })
  await flush(() => {
    loadMoreFn!()
  })
  t.is($('.issues')!.getAttribute('data-titles'), 'Issue 1,Issue 2,Issue 3,Issue 4,Issue 5,Late')
  t.is($('.issues')!.getAttribute('data-has-more'), 'false')
  unmount()
})

it('useQueryResult + paginate: a service returning plain arrays ends on its short last page', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, issuesService } = createPaginateApp({ totalIssues: 4 })
  // A non-paginated Feathers service (paginate: false) honors $limit/$skip but
  // answers with a bare array — no reported limit to read the page size from.
  const find = issuesService.find.bind(issuesService)
  issuesService.find = (async (params: unknown) => (await find(params as never)).data) as never

  let loadMoreFn: (() => void) | null = null
  function IssueList() {
    const { data, hasMore, loadMore } = useQueryResult(
      figbird.q.issues.orderBy('rank', 'asc').paginate({ pageSize: 3 }),
    )
    useLayoutEffect(() => {
      loadMoreFn = loadMore
    })
    return (
      <div className='issues' data-count={String(data.length)} data-has-more={String(hasMore)} />
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>...</div>}>
        <IssueList />
      </React.Suspense>
    </App>,
  )
  await flush()
  t.is($('.issues')!.getAttribute('data-has-more'), 'true')

  await flush(() => {
    loadMoreFn!()
  })
  t.is($('.issues')!.getAttribute('data-count'), '4')
  t.is($('.issues')!.getAttribute('data-has-more'), 'false', 'the one-row page is the last')
  t.is(issuesService.counts.find, 2, 'no extra request for an empty page')
  unmount()
})

it('useQueryResult + paginate: includeTotal exposes total from the first page meta', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird } = createPaginateApp({ totalIssues: 12 })

  function IssueList() {
    const { total } = useQueryResult(
      figbird.q.issues.orderBy('rank', 'asc').paginate({ pageSize: 4, includeTotal: true }),
    )
    return <div className='issues' data-total={String(total ?? 'unset')} />
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>...</div>}>
        <IssueList />
      </React.Suspense>
    </App>,
  )

  await flush()
  t.is($('.issues')!.getAttribute('data-total'), '12')

  unmount()
})

it('useQueryResult + paginate: total is undefined when adapter omits it', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird } = createPaginateApp({ totalIssues: 12, skipTotal: true })

  function IssueList() {
    const { total } = useQueryResult(
      figbird.q.issues.orderBy('rank', 'asc').paginate({ pageSize: 4, includeTotal: true }),
    )
    return <div className='issues' data-total={String(total ?? 'unset')} />
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>...</div>}>
        <IssueList />
      </React.Suspense>
    </App>,
  )

  await flush()
  t.is($('.issues')!.getAttribute('data-total'), 'unset')

  unmount()
})

it('useQueryResult + paginate: refetch drops follow-up pages and re-fetches page 0 in place', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, issuesService } = createPaginateApp({ totalIssues: 9 })

  let loadMoreFn: (() => void) | null = null
  let refetchFn: (() => void) | null = null

  function IssueList() {
    const { data, loadMore, refetch, hasMore } = useQueryResult(
      figbird.q.issues.orderBy('rank', 'asc').paginate({ pageSize: 3 }),
    )
    useLayoutEffect(() => {
      loadMoreFn = loadMore
      refetchFn = refetch
    })
    return (
      <div className='issues' data-count={String(data.length)} data-has-more={String(hasMore)} />
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>...</div>}>
        <IssueList />
      </React.Suspense>
    </App>,
  )

  await flush()

  // Load 3 pages: total 9 visible
  await flush(() => loadMoreFn!())
  await flush(() => loadMoreFn!())
  t.is($('.issues')!.getAttribute('data-count'), '9')

  const findCountBefore = issuesService.counts.find

  // refetch: pages 1+ are dropped, only page 0 re-fetches
  await flush(() => refetchFn!())
  t.is($('.issues')!.getAttribute('data-count'), '3')
  t.is(issuesService.counts.find, findCountBefore + 1, 'refetch must re-fetch only page 0')
  t.is($('.issues')!.getAttribute('data-has-more'), 'true')

  unmount()
})

it('useQueryResult + paginate: composes with .related() — relations attach to every page', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers, issuesService } = createPaginateApp({ totalIssues: 4 })

  let refetchFn: (() => void) | null = null
  let loadMoreFn: (() => void) | null = null

  function IssueList() {
    const { data, loadMore, refetch, error } = useQueryResult(
      figbird.q.issues.orderBy('rank', 'asc').paginate({ pageSize: 2 }).related('comments'),
    )
    useLayoutEffect(() => {
      loadMoreFn = loadMore
      refetchFn = refetch
    })
    return (
      <div
        className='issues'
        data-error={error?.message ?? ''}
        data-rows={data.map(issue => `${issue.title}:${issue.comments.length}`).join('|')}
      />
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>...</div>}>
        <IssueList />
      </React.Suspense>
    </App>,
  )

  await flush()

  t.is($('.issues')!.getAttribute('data-rows'), 'Issue 1:1|Issue 2:1')

  await flush(() => loadMoreFn!())
  t.is($('.issues')!.getAttribute('data-rows'), 'Issue 1:1|Issue 2:1|Issue 3:1|Issue 4:1')

  const find = issuesService.find
  issuesService.find = async () => {
    throw new Error('refresh failed')
  }
  await flush(() => refetchFn!())
  t.is($('.issues')!.getAttribute('data-error'), 'refresh failed')

  await flush(async () => {
    await feathers.service('comments').create({ id: 99, issueId: 99, body: 'Inserted comment' })
    await issuesService.create({ id: 99, title: 'Inserted', status: 'open', rank: 0 })
  })
  t.is($('.issues')!.getAttribute('data-rows'), 'Inserted:1|Issue 1:1')
  t.is($('.issues')!.getAttribute('data-error'), 'refresh failed')
  t.falsy($('.fallback'), 'relation synchronization preserves the visible result')

  issuesService.find = find
  await flush(() => refetchFn!())
  t.is($('.issues')!.getAttribute('data-rows'), 'Inserted:1|Issue 1:1')
  t.is($('.issues')!.getAttribute('data-error'), '')

  unmount()
})

it('useQueryResult + paginate: loadMore fetches relations for the new page only', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createPaginateApp({ totalIssues: 4 })
  const comments = feathers.service('comments')
  const find = comments.find.bind(comments)
  const requested: unknown[] = []
  comments.find = (params => {
    requested.push(params?.query?.issueId)
    return find(params)
  }) as typeof find

  let loadMoreFn: (() => void) | null = null
  const renders: string[] = []

  function IssueList() {
    const { data, loadMore } = useQueryResult(
      figbird.q.issues.orderBy('rank', 'asc').paginate({ pageSize: 2 }).related('comments'),
    )
    useLayoutEffect(() => {
      loadMoreFn = loadMore
    })
    const rows = data.map(issue => `${issue.id}:${issue.comments.length}`).join('|')
    renders.push(rows)
    return <div className='issues' data-rows={rows} />
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>...</div>}>
        <IssueList />
      </React.Suspense>
    </App>,
  )

  await flush()
  await flush(() => loadMoreFn!())

  t.is($('.issues')!.getAttribute('data-rows'), '1:1|2:1|3:1|4:1')
  t.deepEqual(requested, [{ $in: [1, 2] }, { $in: [3, 4] }])
  t.true(
    renders.every(rows => rows.startsWith('1:1|2:1')),
    'loaded parents keep their relations while the new page resolves',
  )

  unmount()
})

it('useQueryResult + paginate: realtime create that provably sorts into a page merges locally', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers, issuesService } = createPaginateApp({ totalIssues: 5 })

  function IssueList() {
    const { data, hasMore } = useQueryResult(
      figbird.q.issues.orderBy('rank', 'asc').paginate({ pageSize: 3 }),
    )
    return (
      <div
        className='issues'
        data-count={String(data.length)}
        data-titles={data.map(i => i.title).join(',')}
        data-has-more={String(hasMore)}
      />
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>...</div>}>
        <IssueList />
      </React.Suspense>
    </App>,
  )

  await flush()
  // Page 0: rank 1,2,3 — hasMore true (full page)
  t.is($('.issues')!.getAttribute('data-count'), '3')
  t.is($('.issues')!.getAttribute('data-has-more'), 'true')
  const findCountBefore = issuesService.counts.find

  // Insert a new issue with rank 0 — it should sort to the front of page 0.
  await flush(async () => {
    await feathers.service('issues').create({
      id: 99,
      title: 'Inserted',
      status: 'open',
      rank: 0,
    })
  })

  // The new row sorts strictly inside page 0's window (rank 0 < rank 1), so window
  // maintenance inserts it locally and evicts the overflow row — no refetch.
  t.is(
    issuesService.counts.find,
    findCountBefore,
    'a provable insert must merge locally without a refetch',
  )
  t.is(
    $('.issues')!.getAttribute('data-titles'),
    'Inserted,Issue 1,Issue 2',
    'inserted row must appear at the top of page 0, evicting the overflow row',
  )
  t.is($('.issues')!.getAttribute('data-count'), '3')

  unmount()
})

it('useQuery + paginate: .server() makes an offset page refetch on realtime', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers, issuesService } = createPaginateApp({ totalIssues: 5 })

  function IssueList() {
    const data = useQuery(
      figbird.q.issues.orderBy('rank', 'asc').server().paginate({ pageSize: 3 }),
    )
    return <div className='issues' data-titles={data.map(issue => issue.title).join(',')} />
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>...</div>}>
        <IssueList />
      </React.Suspense>
    </App>,
  )

  await flush()
  const findCountBefore = issuesService.counts.find

  await flush(async () => {
    await feathers.service('issues').create({
      id: 99,
      title: 'Inserted',
      status: 'open',
      rank: 0,
    })
  })

  t.is(issuesService.counts.find, findCountBefore + 1)
  t.is($('.issues')!.getAttribute('data-titles'), 'Inserted,Issue 1,Issue 2')
  unmount()
})

test('offset paginate: loadMore after refetch preserves SWR cached rows while revalidating', async t => {
  const { figbird, issuesService } = createPaginateApp({ totalIssues: 6 })
  t.teardown(() => figbird.dispose())

  let releasePage1 = () => {}
  let holdNextSkip3 = false
  const originalFind = issuesService.find.bind(issuesService)
  issuesService.find = async (params?: Record<string, unknown>) => {
    const query = (params?.query ?? {}) as Record<string, unknown>
    if (holdNextSkip3 && query.$skip === 3) {
      holdNextSkip3 = false
      await new Promise<void>(resolve => {
        releasePage1 = resolve
      })
    }
    return originalFind(params)
  }

  const ref = figbird.query(figbird.q.issues.orderBy('rank', 'asc').paginate({ pageSize: 3 }))
  t.teardown(ref.subscribe(() => {}, { staleTime: Infinity }))
  await new Promise(resolve => setTimeout(resolve, 20))
  ref.loadMore()
  await new Promise(resolve => setTimeout(resolve, 20))
  t.deepEqual(
    ref.getSnapshot().data?.map(issue => issue.id),
    [1, 2, 3, 4, 5, 6],
  )

  // Manual refetch resets to page 0 (advancing page 0's revision past cached page 1).
  ref.refetch()
  await new Promise(resolve => setTimeout(resolve, 20))
  t.deepEqual(
    ref.getSnapshot().data?.map(issue => issue.id),
    [1, 2, 3],
  )

  // Update page 1 on the server without emitting realtime, hold the SWR refetch, and call loadMore().
  issuesService.data[4] = { ...issuesService.data[4]!, title: 'Issue 4 updated' }
  holdNextSkip3 = true
  ref.loadMore()
  await new Promise(resolve => setTimeout(resolve, 20))

  const duringRevalidate = ref.getSnapshot()
  t.true(duringRevalidate.pagination?.isLoadingMore)
  t.deepEqual(
    duringRevalidate.data?.map(issue => issue.id),
    [1, 2, 3, 4, 5, 6],
    'offset loadMore() must keep cached SWR rows visible while revalidating',
  )

  releasePage1()
  await new Promise(resolve => setTimeout(resolve, 20))

  const settled = ref.getSnapshot()
  t.false(settled.pagination?.isLoadingMore)
  t.is(settled.data?.find(issue => issue.id === 4)?.title, 'Issue 4 updated')
})

test('offset paginate: loadMore onto a page request already in flight uses its response', async t => {
  const { figbird, issuesService } = createPaginateApp({ totalIssues: 6 })
  t.teardown(() => figbird.dispose())

  let releasePage1 = () => {}
  let page1Requests = 0
  const originalFind = issuesService.find.bind(issuesService)
  issuesService.find = async (params?: Record<string, unknown>) => {
    const query = (params?.query ?? {}) as Record<string, unknown>
    if (query.$skip === 3) {
      page1Requests++
      if (page1Requests === 1) {
        await new Promise<void>(resolve => {
          releasePage1 = resolve
        })
      }
    }
    return originalFind(params)
  }

  const ref = figbird.query(figbird.q.issues.orderBy('rank', 'asc').paginate({ pageSize: 3 }))
  t.teardown(ref.subscribe(() => {}, { staleTime: Infinity }))
  await new Promise(resolve => setTimeout(resolve, 20))

  // Start page 1, then drop it with a refetch while its request is still held.
  ref.loadMore()
  await new Promise(resolve => setTimeout(resolve, 20))
  ref.refetch()
  await new Promise(resolve => setTimeout(resolve, 20))
  t.deepEqual(
    ref.getSnapshot().data?.map(issue => issue.id),
    [1, 2, 3],
  )

  // Re-attaching page 1 joins the held request: an offset page is addressed by position
  // alone, so its response is that page and needs no second fetch.
  ref.loadMore()
  releasePage1()
  await new Promise(resolve => setTimeout(resolve, 20))
  t.deepEqual(
    ref.getSnapshot().data?.map(issue => issue.id),
    [1, 2, 3, 4, 5, 6],
  )
  t.is(page1Requests, 1)
})
