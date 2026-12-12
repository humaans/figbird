/**
 * Layout and routing shell. Feature panes live in their own modules:
 * IssueList, ActivityPanel, NewIssueModal, DemoControls, LiveFeedback, and pages/.
 */

import { Component, Suspense, useState, type ReactNode } from 'react'
import { DelayedFallback } from 'figbird'
import { Link, Router, Routes, useRoute } from 'react-space-router'
import { ActivityPanel } from './components/ActivityPanel'
import { DemoControls } from './components/DemoControls'
import { IssueListPane } from './components/IssueList'
import { ConnectionStatusPill, EventToasts } from './components/LiveFeedback'
import { NewIssueModal } from './components/NewIssueModal'
import { setCurrentUserId, useCurrentUserId } from './currentUser'
import { demoControl, useDemoState } from './demoControl'
import { allUsers, figbird, useQuery } from './figbird'
import { issueDetailRouteQueries } from './pages/IssueDetail/queries'
import { TeamsPage } from './pages/Teams/screen'
import { ArchivePage } from './pages/Archive/screen'
import { DetailSkeleton, SkeletonRows } from './components/ui'

function EmptyDetail() {
  return (
    <main className='detail'>
      <div className='welcome'>
        <div className='eyebrow'>Figbird demo</div>
        <h1 className='welcome-title'>Pick an issue from the list</h1>
        <p className='welcome-lead'>
          Every panel here is a live relational query. Click any ⓘ icon to inspect the exact query
          or mutation behind it.
        </p>
        <ul className='welcome-tips'>
          <li>
            <strong>Open two windows side by side</strong> — switch the active user in the top right
            and watch edits, comments, reactions, and archives sync live.
          </li>
          <li>
            <strong>Flip Latency → slow</strong> in <em>Demo controls</em> and rapid-click{' '}
            <em>Boost +12</em>, change Assignee, or type tasks to watch per-record serialization and
            coalescing queues.
          </li>
          <li>
            <strong>Arm Fail next mutation</strong> before archiving an issue or creating one with
            labels to watch atomic multi-service rollback and the global <code>figbird.events</code>{' '}
            toast.
          </li>
        </ul>
      </div>
    </main>
  )
}

/**
 * A cold `.get(id)` of a nonexistent issue enters the error state and throws
 * from `useQuery` — "this must exist" semantics. This boundary (keyed by issue
 * id alongside the Suspense boundary, so each issue gets a fresh start) renders
 * the not-found screen for that case; realtime removal of an issue you're already
 * viewing keeps the last data and surfaces ItemRemovedError, which the screen handles.
 */
class DetailErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  render() {
    if (this.state.error) {
      return (
        <main className='detail'>
          <div className='detail-empty'>
            <div className='detail-empty-title'>
              {'code' in this.state.error && this.state.error.code === 404
                ? 'Issue not found'
                : 'Could not load issue'}
            </div>
            <div className='detail-empty-hint'>{this.state.error.message}</div>
            <button className='link' onClick={() => this.setState({ error: null })}>
              Try again
            </button>
          </div>
        </main>
      )
    }
    return this.props.children
  }
}

function WorkspaceSkeleton() {
  return (
    <div className='grid'>
      <aside className='list'>
        <header className='section-head'>
          <span className='eyebrow'>Issues</span>
        </header>
        <SkeletonRows count={8} />
      </aside>
      <DetailSkeleton />
      <aside className='aside'>
        <header className='section-head'>
          <span className='eyebrow'>Activity</span>
        </header>
        <SkeletonRows count={4} compact />
      </aside>
    </div>
  )
}

function NavTab({ href, label }: { href: string; label: string }) {
  const route = useRoute()
  const path = route?.pathname ?? '/'
  const isActive =
    href === '/' ? path === '/' || path.startsWith('/issues/') : path.startsWith(href)
  return (
    <Link href={href} className={`nav-link${isActive ? ' active' : ''}`}>
      {label}
    </Link>
  )
}

function UserSwitcher() {
  const users = useQuery(allUsers)
  const currentUserId = useCurrentUserId()
  const active = users.find(u => u.id === currentUserId)

  return (
    <label
      className='user-switcher'
      title='Per-tab active user (open two windows as different teammates)'
    >
      <span aria-hidden>{active?.avatar ?? '○'}</span>
      <select
        aria-label='Acting as user'
        value={currentUserId}
        onChange={e => setCurrentUserId(Number(e.target.value))}
      >
        {users.map(user => (
          <option key={user.id} value={user.id}>
            {user.name}
          </option>
        ))}
      </select>
    </label>
  )
}

function DemoStatusPills() {
  const demoState = useDemoState()
  if (!demoState) return null

  return (
    <>
      {demoState.latency !== 'fast' ? (
        <span className='nav-pill latency' title='Simulated server latency'>
          latency: {demoState.latency}
        </span>
      ) : null}
      {demoState.chaosArmed ? (
        <button
          type='button'
          className='nav-pill chaos'
          onClick={() => void demoControl.set({ chaosArmed: false }).catch(() => {})}
          title='Next write will fail and roll back — click to disarm'
        >
          chaos armed ×
        </button>
      ) : null}
    </>
  )
}

function Workspace({ children }: { children?: ReactNode }) {
  const route = useRoute()
  const path = route?.pathname ?? '/'
  const isFull = path.startsWith('/teams') || path.startsWith('/archive')
  // Keyed Suspense boundary for issue detail: each id starts cold so the destination
  // shows its own skeleton instead of leaking the previous issue's data while the
  // new one loads.
  const issueId = path.startsWith('/issues/') ? (route?.params?.id ?? null) : null
  const [showNewIssue, setShowNewIssue] = useState(false)

  return (
    <>
      <nav className='nav'>
        <span className='brand'>figbird</span>
        <NavTab href='/' label='Issues' />
        <NavTab href='/teams' label='Teams' />
        <NavTab href='/archive' label='Archive' />
        <button className='link new-issue-btn' onClick={() => setShowNewIssue(true)}>
          + New issue
        </button>
        <span className='spacer' />
        <ConnectionStatusPill />
        <DemoStatusPills />
        <Suspense fallback={null}>
          <UserSwitcher />
        </Suspense>
      </nav>
      {isFull ? (
        <div className='full grid-fade'>{children}</div>
      ) : (
        <div className='grid grid-fade'>
          <IssueListPane />
          <DetailErrorBoundary key={issueId ?? 'empty'}>
            <Suspense fallback={<DetailSkeleton />}>{children}</Suspense>
          </DetailErrorBoundary>
          <aside className='aside'>
            <ActivityPanel />
          </aside>
        </div>
      )}
      {showNewIssue ? <NewIssueModal onClose={() => setShowNewIssue(false)} /> : null}
    </>
  )
}

const routes = [
  {
    component: Workspace,
    routes: [
      { path: '/', component: EmptyDetail },
      // Lazy route: the screen chunk downloads in parallel with its data preparation,
      // so navigation latency is max(chunk, data) instead of chunk + data.
      {
        path: '/issues/:id',
        resolver: () => import('./pages/IssueDetail/screen'),
        queries: issueDetailRouteQueries,
      },
      // Eager route, on purpose — a small screen with no route-critical data doesn't
      // earn a chunk split. The demo shows both styles.
      { path: '/teams', component: TeamsPage },
      { path: '/archive', component: ArchivePage },
    ],
  },
]

const routerData = {
  prepare: figbird.prepare.bind(figbird),
  prefetch: figbird.prefetch.bind(figbird),
}

export function App() {
  return (
    <div className='app'>
      <Router routes={routes} data={routerData} prefetchHoverDelayMs={100}>
        <Suspense
          fallback={
            <DelayedFallback delay={250}>
              <WorkspaceSkeleton />
            </DelayedFallback>
          }
        >
          <Routes />
        </Suspense>
      </Router>
      <EventToasts />
      <DemoControls />
    </div>
  )
}
