/**
 * Left pane of the issues workspace: search, filter chips (including a
 * relational dotted-path filter and a client-evaluated custom operator), and
 * the paginated live issue list with hover prefetch and cross-surface
 * `useMutating` activity indicators.
 */

import { Suspense, useState, useTransition } from 'react'
import { Link, useRoute } from 'react-space-router'
import { useDebouncedTransition } from 'figbird'
import {
  q,
  useMutating,
  useQuery,
  useQueryResult,
  type Issue,
  type Label,
  type Team,
  type User,
} from '../figbird'
import { Explain } from './Explain'
import { StatusDot, SkeletonRows, escapeRegExp } from './ui'

function useSelectedIssueId(): number | null {
  const route = useRoute()
  const idStr = route?.params?.id
  if (idStr == null) return null
  const n = Number(idStr)
  return Number.isFinite(n) ? n : null
}

// ----- Issue list pane (search + filters + infinite pagination) -----

type StatusFilter = 'all' | 'open' | 'closed'

interface ListFilters {
  status: StatusFilter
  teamId: number | null
  highPriority: boolean
}

function buildWhere(filters: ListFilters, searchTerm?: string): Record<string, unknown> {
  const where: Record<string, unknown> = {}
  if (filters.status !== 'all') where.status = filters.status
  if (filters.teamId != null) where['assignee.teamId'] = filters.teamId
  if (filters.highPriority) where.$priorityBand = 'high'
  if (searchTerm) where.title = { $regex: escapeRegExp(searchTerm), $options: 'i' }
  return where
}

export function IssueListPane() {
  const [searchInput, setSearchInput] = useState('')
  const search = useDebouncedTransition(searchInput.trim(), 250)
  const [status, setStatus] = useState<StatusFilter>('all')
  const [teamId, setTeamId] = useState<number | null>(null)
  const [highPriority, setHighPriority] = useState(false)
  const [isPending, filterTransition] = useTransition()

  const teams = useQuery(q.teams)

  const setStatusFilter = (next: StatusFilter) => filterTransition(() => setStatus(next))
  const setTeamFilter = (next: number | null) => filterTransition(() => setTeamId(next))
  const toggleHighPriority = () => filterTransition(() => setHighPriority(value => !value))

  const filters: ListFilters = { status, teamId, highPriority }
  const filterSnippet = formatFilterSnippet(filters, teams)

  return (
    <aside className='list'>
      <div className='list-controls'>
        <div className='search-line'>
          <input
            value={searchInput}
            onChange={e => setSearchInput(e.target.value)}
            placeholder='Search issues…'
            className='search-input'
          />
          <Explain
            label='Server-authoritative search'
            query={`q.issues
  .where({
    ...activeFilters,
    title: { $regex: term, $options: 'i' },
  })
  .orderBy('updatedAt', 'desc')
  .limit(30)
  .related('assignee')
  .related('team')
  .related('labels')`}
          >
            The search query carries <code>$regex</code>, an unregistered operator figbird's local
            matcher can't evaluate — figbird classifies the query <em>server-authoritative</em>{' '}
            automatically (no <code>.server()</code> needed): realtime events trigger a refetch
            instead of a local merge. Active status, team, and priority chips stay applied while
            searching, and typing commits through <code>useDebouncedTransition</code> so previous
            results stay visible while the next term loads.
          </Explain>
        </div>
        <div className='filter-row'>
          {(['all', 'open', 'closed'] as const).map(s => (
            <button
              key={s}
              className={`chip${status === s ? ' active' : ''}`}
              onClick={() => setStatusFilter(s)}
            >
              {s}
            </button>
          ))}
          <button
            className={`chip${highPriority ? ' active' : ''}`}
            onClick={toggleHighPriority}
            title='Custom $priorityBand operator (priority ≥ 70) registered on FeathersAdapter'
          >
            high priority
          </button>
          <span className='sep' aria-hidden>
            ·
          </span>
          <button
            className={`chip${teamId === null ? ' active' : ''}`}
            onClick={() => setTeamFilter(null)}
          >
            any team
          </button>
          {teams.map(team => (
            <button
              key={team.id}
              className={`chip${teamId === team.id ? ' active' : ''}`}
              onClick={() => setTeamFilter(team.id)}
              title={`Issues whose assignee is on ${team.name}`}
            >
              {team.name}
            </button>
          ))}
          <Explain label='Relational filter & custom operator' query={filterSnippet}>
            Team chips filter by <code>'assignee.teamId'</code> — a field on the <em>related</em>{' '}
            user, resolved with a join on the server and evaluated against the entity cache locally.{' '}
            <strong>high priority</strong> sends <code>$priorityBand: 'high'</code>, a custom
            operator registered in <code>FeathersAdapter({'{ operators }'})</code>: unlike
            unregistered <code>$regex</code>, figbird knows how to evaluate it locally so queries
            using it stay realtime-mergeable.
          </Explain>
        </div>
      </div>
      <div className={`list-body${isPending ? ' pending' : ''}`}>
        <Suspense fallback={<ListSkeleton />}>
          {search !== '' ? (
            <SearchResults term={search} filters={filters} typing={search !== searchInput.trim()} />
          ) : (
            <PaginatedIssueRows filters={filters} />
          )}
        </Suspense>
      </div>
    </aside>
  )
}

function PaginatedIssueRows({ filters }: { filters: ListFilters }) {
  const {
    data: issues,
    isFetching,
    loadMore,
    hasMore,
    isLoadingMore,
    total,
  } = useQueryResult(
    q.issues
      .where(buildWhere(filters))
      .orderBy('updatedAt', 'desc')
      .paginate({ pageSize: 25, includeTotal: true })
      .related('assignee')
      .related('team')
      .related('labels'),
  )

  return (
    <>
      <header className='section-head'>
        <span className='eyebrow'>Issues</span>
        <span className='count'>
          {issues.length}
          {total != null ? ` of ${total}` : ''}
        </span>
        <StatusDot active={isFetching} />
        <Explain
          label='Paginated live list'
          query={`q.issues
  .where(filters)
  .orderBy('updatedAt', 'desc')
  .paginate({ pageSize: 25, includeTotal: true })
  .related('assignee')
  .related('team')
  .related('labels') // two-hop via issueLabels`}
        >
          The list is one <code>.paginate({'{ pageSize: 25 }'})</code> query — each page is its own
          window on the server. Windowed queries are <em>server-window</em> class: realtime events
          can change membership invisibly (a row you can't see may now belong), so figbird refetches
          the affected pages instead of guessing. Comment counts come from{' '}
          <code>issue.commentIds</code>, a server-maintained id list — no comments are fetched here
          at all. Each row also calls <code>useMutating({'{ service: "issues", id }'})</code> to
          pulse while writes from any screen are in flight, and hover prefetches the detail route.
        </Explain>
      </header>
      {issues.length === 0 ? (
        <p className='empty-line'>No issues match these filters.</p>
      ) : (
        <ul className='issue-rows'>
          {issues.map(issue => (
            <IssueRow key={issue.id} issue={issue} />
          ))}
        </ul>
      )}
      {hasMore ? (
        <div className='list-foot'>
          <button className='link' onClick={loadMore} disabled={isLoadingMore}>
            {isLoadingMore ? 'Loading…' : 'Load more'}
          </button>
        </div>
      ) : null}
    </>
  )
}

function SearchResults({
  term,
  filters,
  typing,
}: {
  term: string
  filters: ListFilters
  typing: boolean
}) {
  // No `.server()` needed: `$regex` is an operator figbird's local matcher can't
  // evaluate, so the query classifies server-authoritative automatically.
  const { data: issues, isFetching } = useQueryResult(
    q.issues
      .where(buildWhere(filters, term))
      .orderBy('updatedAt', 'desc')
      .limit(30)
      .related('assignee')
      .related('team')
      .related('labels'),
  )

  return (
    <>
      <header className='section-head'>
        <span className='eyebrow'>Search</span>
        <span className='count'>
          {issues.length} match{issues.length === 1 ? '' : 'es'}
        </span>
        <StatusDot active={isFetching || typing} />
      </header>
      {issues.length === 0 ? (
        <p className='empty-line'>No matches.</p>
      ) : (
        <ul className='issue-rows'>
          {issues.map(issue => (
            <IssueRow key={issue.id} issue={issue} highlight={term} />
          ))}
        </ul>
      )}
    </>
  )
}

type IssueRowData = Issue & {
  assignee: User | null
  team: Team | null
  labels?: Label[]
}

function IssueRow({ issue, highlight }: { issue: IssueRowData; highlight?: string }) {
  const selectedId = useSelectedIssueId()
  // Cross-surface mutation tracking: lights up while any mutation touches this
  // issue (e.g., an inline edit on IssueDetail or an optimistic create).
  const isMutating = useMutating({ service: 'issues', id: issue.id })
  const commentCount = issue.commentIds?.length ?? 0

  return (
    <li>
      <Link
        href={`/issues/${issue.id}`}
        className={`issue-row ${issue.id === selectedId ? 'selected' : ''}`}
        prefetch
      >
        <span className={`status-dot ${issue.status}${isMutating ? ' mutating' : ''}`} />
        <span className='issue-row-main'>
          <span className='issue-row-title'>
            {highlight ? <HighlightedText text={issue.title} q={highlight} /> : issue.title}
          </span>
          <span className='issue-row-meta'>
            {isMutating ? <span className='row-syncing'>syncing · </span> : null}
            {issue.assignee?.name ?? 'unassigned'}
            {' · '}
            {issue.team?.name ?? '—'}
            {' · '}
            {commentCount} {commentCount === 1 ? 'comment' : 'comments'}
            {issue.labels?.length ? (
              <>
                {' '}
                {issue.labels.map(label => (
                  <span key={label.id} className={`label mini ${label.tone}`}>
                    {label.name}
                  </span>
                ))}
              </>
            ) : null}
          </span>
        </span>
      </Link>
    </li>
  )
}

function HighlightedText({ text, q }: { text: string; q: string }) {
  const parts = text.split(new RegExp(`(${escapeRegExp(q)})`, 'gi'))
  return (
    <>
      {parts.map((part, i) =>
        part.toLowerCase() === q.toLowerCase() ? <mark key={i}>{part}</mark> : part,
      )}
    </>
  )
}

function ListSkeleton() {
  return (
    <>
      <header className='section-head'>
        <span className='eyebrow'>Issues</span>
      </header>
      <SkeletonRows count={8} />
    </>
  )
}

function formatFilterSnippet(filters: ListFilters, teams: readonly Team[]): string {
  const lines = [
    ...(filters.status !== 'all' ? [`  status: '${filters.status}',`] : []),
    ...(filters.teamId != null
      ? [
          `  'assignee.teamId': ${filters.teamId}, // ${teams.find(t => t.id === filters.teamId)?.name}`,
        ]
      : []),
    ...(filters.highPriority
      ? [`  $priorityBand: 'high', // custom operator registered on FeathersAdapter`]
      : []),
  ]
  return lines.length > 0
    ? `q.issues.where({\n${lines.join('\n')}\n})`
    : `// no filters active — toggle some chips and\n// reopen this popover; it reflects live state\nq.issues.where({})`
}
