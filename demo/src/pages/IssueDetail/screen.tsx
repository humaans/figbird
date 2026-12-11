/**
 * Issue detail screen — the lazy chunk.
 *
 * Imported via `resolver: () => import('./screen')` so the screen code lives in
 * its own bundle. The router prepares the route's declared queries (eager) and
 * this `import()` (lazy) in parallel, so total navigation latency becomes
 * `max(chunk, data)` instead of `chunk + data`.
 *
 * Write-side lessons on this screen:
 * - Fire-and-forget optimistic writes call `m` directly — writes to the same
 *   record serialize and rebase automatically without locking the toolbar.
 * - `useMutating` surfaces a live "syncing" pill (mirrored on IssueList).
 * - Archive commits across two services atomically via `figbird.transaction()`.
 * - Delete uses `m.issues.confirmed.remove()` + `useAction` so destructive
 *   removal holds its pending label and waits for the server ack.
 */

import { useRef } from 'react'
import { isItemRemovedError } from 'figbird'
import { useNavigate, useRoute } from 'react-space-router'
import {
  nextClientId,
  q,
  useAction,
  useFigbird,
  useMutating,
  useMutations,
  useQueries,
  useQueryResult,
} from '../../figbird'
import { Explain } from '../../components/Explain'
import { StatusDot } from '../../components/ui'
import { CommentsPanel } from './Comments'
import { EditableDescription, EditableTitle } from './Editable'
import { issueDetailQuery } from './queries'
import { TasksPanel } from './Tasks'

function Sep() {
  return (
    <span aria-hidden className='sep'>
      ·
    </span>
  )
}

export default function IssueDetailScreen() {
  const route = useRoute()
  const idRaw = route?.params?.id
  const issueId = typeof idRaw === 'string' || typeof idRaw === 'number' ? Number(idRaw) : NaN

  if (!Number.isFinite(issueId)) {
    return (
      <main className='detail'>
        <div className='detail-empty'>
          <div className='detail-empty-title'>Invalid issue id</div>
          <div className='detail-empty-hint'>The URL must look like /issues/&lt;id&gt;.</div>
        </div>
      </main>
    )
  }

  return <IssueDetailLoaded issueId={issueId} />
}

function IssueDetailLoaded({ issueId }: { issueId: number }) {
  const figbird = useFigbird()
  const m = useMutations()
  const navigate = useNavigate()
  // The route's queries declaration warmed this exact query before the chunk arrived. The Suspense
  // boundary above (keyed by issueId) renders its skeleton if we're still cold.
  const {
    data: issue,
    error,
    isFetching,
    refetch,
  } = useQueryResult(issueDetailQuery({ id: issueId }))

  // Reference sets. Each is its own query and fetches from the server; the rows are
  // shared with the preloaded `.all()` lists.
  const [users, teams, labels] = useQueries([q.users, q.teams, q.labels])

  // Confirmed write with local pending/error UI: destructive deletion waits for
  // the server ack before removing the record from cache and leaving the screen.
  const remove = useAction('delete', async () => {
    await m.issues.confirmed.remove(issue!.id)
    navigate('/')
  })

  // Cross-surface activity signal: true while ANY mutation touches this issue
  // (from this screen, the list, or a transaction). Shown as a non-blocking
  // syncing pill here and mirrored on the matching row in IssueList.
  const syncing = useMutating({ service: 'issues', id: issue?.id })
  const archiving = useMutating({ service: 'archivedIssues', id: issue?.id })
  const archivingRef = useRef(false)

  const wasRemoved = isItemRemovedError(error)

  if (wasRemoved || !issue) {
    return (
      <main className='detail'>
        <div className='detail-empty'>
          <div className='detail-empty-title'>
            {wasRemoved ? 'Issue removed' : 'Issue not found'}
          </div>
          <div className='detail-empty-hint'>
            {wasRemoved
              ? 'It was deleted or archived in another tab or by another client.'
              : "The id doesn't exist on the server."}
          </div>
        </div>
      </main>
    )
  }

  // Atomic multi-service transaction: create the archive record and remove the
  // active issue in one server commit (or roll back both together on failure).
  const archive = () => {
    if (archiving || archivingRef.current) return
    archivingRef.current = true
    void figbird
      .transaction(tx => {
        tx.m.archivedIssues.create({
          id: issue.id,
          title: issue.title,
          assigneeId: issue.assigneeId,
          teamId: issue.teamId,
          deletedAt: new Date().toISOString(),
          deletionReason: 'Archived from workspace',
        })
        tx.m.issues.remove(issue.id)
      })
      .catch(() => {})
      .finally(() => {
        archivingRef.current = false
      })
    navigate('/')
  }

  // Optimistic patches settle in the background; global `EventToasts` reports
  // any rollback via `figbird.events`.
  const patchIssue = (patch: Partial<typeof issue>) => {
    void m.issues.patch(issue.id, patch).catch(() => {})
  }

  // The foreign key is part of the optimistic root projection. Resolve it against
  // the already-loaded reference lists as a final UI fallback while a cold
  // relational leaf is fetched.
  const assignee = issue.assignee ?? users.find(user => user.id === issue.assigneeId)
  const team = issue.team ?? teams.find(candidate => candidate.id === issue.teamId)
  const existingLabelIds = new Set(issue.labels.map(label => label.id))
  const availableLabels = labels.filter(label => !existingLabelIds.has(label.id))

  return (
    <main className='detail'>
      <header className='detail-head'>
        <div className='detail-meta-line'>
          <span className={`status-dot ${issue.status}`} />
          <span className={`detail-status ${issue.status}`}>{issue.status}</span>
          <span className='dim'>·</span>
          <span className='dim'>#{issue.id}</span>
          <span className='dim'>·</span>
          <span className='dim'>priority {issue.priorityScore}</span>
          {syncing ? <span className='sync-pill'>syncing</span> : null}
          <StatusDot active={isFetching} />
          <Explain
            label='Route query issue graph'
            query={`defineQuery(({ id }: { id: number }) =>
  q.issues
    .get(id) // GET /issues/:id
    .related('creator')
    .related('assignee')
    .related('team')
    .related('issueLabels')
    .related('labels')) // two-hop via issueLabels

// one declaration drives navigation prepare
// and row-hover prefetch, in parallel with
// this screen's lazy chunk:
queries: ({ params }) => [
  issueDetailQuery({ id: +params.id }),
  issueTasksQuery({ id: +params.id }),
  issueCommentsQuery({ id: +params.id }),
]`}
          >
            One <code>.get(id)</code> query assembles the whole graph — issue, people, team, labels
            — from per-service caches. The router uses the same query declaration for navigation and
            row-hover prefetch, so warm visits render synchronously inside the issue-keyed Suspense
            boundary. Creating or removing a row in <code>issueLabels</code> flows live through the
            two-hop <code>labels</code> relation; removing the issue in another tab surfaces{' '}
            <code>isItemRemovedError(error)</code>.
          </Explain>
        </div>
        <EditableTitle issueId={issue.id} title={issue.title} />
        <div className='detail-meta detail-pickers'>
          <span className='detail-creator'>
            {issue.creator?.avatar ?? '○'} {issue.creator?.name ?? 'unknown'}
          </span>
          <span className='dim' aria-hidden>
            →
          </span>
          <label className='inline-picker' title='Assignee (optimistic patch)'>
            <span aria-hidden>{assignee?.avatar ?? '○'}</span>
            <select
              aria-label='Assignee'
              value={issue.assigneeId}
              onChange={e => patchIssue({ assigneeId: Number(e.target.value) })}
            >
              {users.map(user => (
                <option key={user.id} value={user.id}>
                  {user.name}
                </option>
              ))}
            </select>
          </label>
          <span className='dim' aria-hidden>
            ·
          </span>
          <label className='inline-picker' title='Team (optimistic patch)'>
            <span
              className='picker-dot'
              style={{ background: team?.accent ?? 'var(--text-dim)' }}
              aria-hidden
            />
            <select
              aria-label='Team'
              value={issue.teamId}
              onChange={e => patchIssue({ teamId: Number(e.target.value) })}
            >
              {teams.map(candidate => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className='label-row'>
          {issue.labels.map(label => {
            const link = issue.issueLabels.find(row => row.labelId === label.id)
            return (
              <span key={label.id} className={`label ${label.tone}`}>
                {label.name}
                {link ? (
                  <button
                    type='button'
                    className='label-remove'
                    onClick={() => void m.issueLabels.remove(link.id).catch(() => {})}
                    aria-label={`Remove ${label.name} label`}
                    title={`Remove ${label.name}`}
                  >
                    ×
                  </button>
                ) : null}
              </span>
            )
          })}
          {availableLabels.length > 0 ? (
            <select
              className='label-add-select'
              aria-label='Add label'
              value=''
              onChange={e => {
                const labelId = Number(e.target.value)
                if (Number.isFinite(labelId) && labelId > 0) {
                  void m.issueLabels
                    .create({ id: nextClientId(), issueId: issue.id, labelId })
                    .catch(() => {})
                }
              }}
            >
              <option value=''>+ label</option>
              {availableLabels.map(label => (
                <option key={label.id} value={label.id}>
                  {label.name}
                </option>
              ))}
            </select>
          ) : null}
        </div>
      </header>

      <EditableDescription issueId={issue.id} description={issue.description} />

      <TasksPanel key={issue.id} issueId={issue.id} users={users} />

      <div className='action-toolbar'>
        <button
          className='link'
          onClick={() => patchIssue({ priorityScore: Math.min(99, issue.priorityScore + 12) })}
        >
          Boost +12
        </button>
        <Sep />
        <button
          className='link'
          onClick={() => patchIssue({ status: issue.status === 'open' ? 'closed' : 'open' })}
        >
          {issue.status === 'open' ? 'Close' : 'Reopen'}
        </button>
        <Sep />
        <button className='link' onClick={archive} disabled={archiving}>
          {archiving ? 'Archiving…' : 'Archive'}
        </button>
        <Sep />
        <button
          className='link danger'
          onClick={() => {
            if (window.confirm('Permanently delete this issue?')) void remove.run()
          }}
          disabled={remove.pending}
        >
          {remove.pending ? 'Deleting…' : 'Delete'}
        </button>
        <span className='spacer' />
        <Explain
          label='Serialized optimistic writes, transactions & confirmed'
          query={`// optimistic writes call m directly — writes to one
// record serialize and rebase automatically:
m.issues.patch(issue.id, { priorityScore: next })

// Archive moves across two services atomically:
figbird.transaction(tx => {
  tx.m.archivedIssues.create({ id: issue.id, … })
  tx.m.issues.remove(issue.id)
})

// Delete opts into confirmed + useAction for pending UI:
const remove = useAction('delete', async () => {
  await m.issues.confirmed.remove(issue.id)
  navigate('/')
})

// cross-surface indicator (also shown on IssueList):
const syncing = useMutating({
  service: 'issues', id: issue.id })`}
        >
          Fire-and-forget optimistic writes call <code>m</code> directly with no hook setup — writes
          to the same record serialize on a per-record lane and rebase over server responses and
          failures, so there is no need to lock the toolbar. Try switching latency to{' '}
          <strong>slow</strong> and rapid-clicking <strong>Boost +12</strong> or changing Assignee
          and Status in quick succession. <strong>Archive</strong> runs an atomic two-service{' '}
          <code>figbird.transaction()</code>, while <strong>Delete</strong> uses{' '}
          <code>m.issues.confirmed.remove()</code> with <code>useAction</code> to hold its pending
          state until the server confirms.
        </Explain>
        <button className='link' onClick={refetch} disabled={isFetching}>
          Refetch
        </button>
      </div>
      {remove.error ? (
        <div className='inline-error detail-error'>
          {remove.error.message}{' '}
          <button type='button' className='link' onClick={remove.reset}>
            Dismiss
          </button>
        </div>
      ) : null}

      <CommentsPanel issueId={issue.id} />
    </main>
  )
}
