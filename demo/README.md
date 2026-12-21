# figbird demo

A small but real product — a realtime issue tracker — where every panel is a live figbird
query. There are no feature tabs: search, relational filters, custom operators, pagination,
virtualized windows, atomic transactions, optimistic mutations, preloaded reference data, and
realtime updates all appear as ordinary product behavior. The ⓘ buttons explain what figbird
is doing behind each piece of UI — including the actual query or mutation shape being used.

## Run

```bash
cd demo
npm install
npm run dev
```

That starts two processes:

- `server` on `http://localhost:5273` — Feathers + socket.io, in-memory data (~90 active
  issues + 5,000 archived issues), an atomic `api/transactions` service, switchable latency
  profiles, and a simulated teammate that comments, reacts, nudges priorities, and closes
  issues every few seconds.
- `client` on `http://localhost:5173` — Vite + React 19 + figbird, configured to resolve
  `figbird` to the parent library's `lib/index.ts` (so HMR picks up library edits).

Tip: open the client in **two windows side by side** and pick a different active user in the
top right of each tab — every edit, comment, reaction, and archive syncs live.

## Reading the code

If you're here to learn figbird, read in this order — each file teaches one idea:

1. **`src/figbird.ts`** — the whole setup: domain types, the schema with all three
   relationship kinds (`one`, `many` incl. a two-hop junction, `embed`), `FeathersAdapter`
   with `feathersTransactions()`, the issues service’s `$priorityBand` operator, the `createHooks` kit
   every component imports from, and `.all()` preloads for the reference services (users,
   teams, labels).
2. **`src/App.tsx`** — layout and routing: keyed Suspense boundaries per issue,
   `DelayedFallback`, route-level query preparation in parallel with lazy chunks, and the
   nav bar’s live status pills + per-tab user switcher.
3. **`src/components/LiveFeedback.tsx`** — global `figbird.events` subscriptions for
   unawaited mutation rollback toasts (`mutate:error`, skipping `isMutationSupersededError`)
   and socket disconnect / reconnect reconciliation status.
4. **`src/components/IssueList.tsx`** — the paginated live list (`.paginate()`), combined
   server-authoritative search (`$regex`), relational filter chips (`'assignee.teamId'`),
   a client-evaluated custom operator (`$priorityBand`), transitions via
   `useDebouncedTransition`, cross-surface `useMutating` row indicators, and hover prefetch.
5. **`src/pages/IssueDetail/`** — the route-prepared screen, one lesson per file:
   - `queries.ts` — `defineQuery` definitions shared by router, hover, and screen
   - `screen.tsx` — the `.get(id)` relational graph, `isItemRemovedError`, per-record
     serialized optimistic writes (inline Assignee/Team pickers, Boost, Close/Reopen, two-way
     label junction editing), atomic Archive via `figbird.transaction()`, and `confirmed`
     Delete via `m.issues.confirmed.remove()`
   - `Editable.tsx` — inline optimistic patch-and-rollback editing via `useAction`
   - `Tasks.tsx` — one issue-local mutation queue for dependent creates, coalesced title
     edits, assignments, completion, and removal
   - `Comments.tsx` — local-exact realtime thread with nested `.related('reactions', r => r.related('user'))`
     and interactive reaction toggles
6. **`src/pages/Teams/screen.tsx`** — windowed relations vs `embed()`, side by side on
   one card.
7. **`src/pages/Archive/`** — virtualized 5,000-row relational window (`useWindowQuery` +
   TanStack Virtual) with atomic **Restore** back to Issues via `figbird.transaction()`.
8. **`src/components/ActivityPanel.tsx`** — three independent realtime queries started in
   parallel via `useQueryResults` and interleaved chronologically by timestamp.
9. **`src/components/NewIssueModal.tsx`** — optimistic create with a client-generated id,
   upgrading to an atomic `figbird.transaction()` across `issues` and `issueLabels` when
   labels are selected.
10. **`src/components/DemoControls.tsx`** — demo-server switches for latency, background
    traffic, forced failures, socket reconnects, and resets. The Figbird browser extension
    provides the query, timeline, event, and write views.

Structure rule: `src/` root is wiring (`main`, `figbird`, `demoControl`, `currentUser`, `App`);
`src/components/` is the shell UI the workspace composes; `src/pages/` is routed screens.
`src/demoControl.ts` and `server.mjs` are demo plumbing, not figbird usage — skip them
unless you're curious how the simulation works.

## Demo controls and devtools

The bottom-right **Demo controls** menu changes server behavior (active overrides also appear
as pills in the top nav):

- **Latency** — fast (default) / realistic / slow, applied server-side. Fast shows off
  warm-cache navigation and optimistic writes; drag to slow and rapid-click actions or
  change filters to watch per-record serialization, delayed spinners, and transitions degrade
  gracefully instead of blocking the UI.
- **Teammate** — toggles the background traffic (on by default).
- **Fail next mutation** — arms a one-shot server failure: your next action or transaction
  (comment, boost, archive, restore, new issue with labels…) fails and figbird rolls the
  optimistic change back everywhere at once, surfacing a toast via `figbird.events`. A task
  queue pauses instead, keeping its projection visible until you choose Retry or Discard.
- **Drop socket** — kills the transport; socket.io auto-reconnects, the top nav reflects the
  offline → reconnected → reconciling sequence via `figbird.events`, and figbird refetches
  active queries to reconcile anything missed.

Install the extension from `extensions/build/chrome` or `extensions/build/firefox`, open
the browser's developer tools, and select the **Figbird** panel. It exposes live queries,
the fetch timeline, events, writes, and the element inspector without any demo-only code.

## Try it in the Figbird panel

1. Let the app load, then open **New issue**. The pickers read the same `allUsers`,
   `allTeams` and `allLabels` queries the shell prepared. While those lists are fresh,
   opening the modal needs no second set of list requests.
2. Open an issue. Its title can come from the list, but Figbird still asks which comments
   belong to the issue. The comment query uses `.all()` to load the entire thread.
3. Turn on slow responses, arm **Fail next mutation** and edit the title. Watch the
   list and detail change together, then revert when the server rejects the edit.

## Where each feature lives

- **Preloaded reference data** — `src/figbird.ts` pins three `.all()` lists for the
  pickers. These services return arrays, so `defaultPageSizeWhenFetchingAll` lets
  the adapter recognize the last short page without an extra request.
  An assignee lookup by id can reuse a loaded user. A team roster still
  needs its own membership query, as do the junction rows connecting issues to labels.
- **Paginated live list** — one `.paginate({ pageSize: 25, includeTotal: true })` query
  ordered by recency. Comment counts come from `issue.commentIds`, a server-maintained id
  list — no comments are fetched for the list at all.
- **Server-authoritative search vs custom operators** — the search box sends `title.$regex`,
  which is unregistered so figbird classifies it server-authoritative automatically. By
  contrast, **high priority** sends `$priorityBand: 'high'`, declared on
  the issues service with `.operators()`, so Figbird can evaluate the filter locally. Page boundaries can still require a refetch. Active filters stay combined with search.
- **Relational filters** — the team chips filter by `'assignee.teamId'`, a field on the
  _related_ user. The server resolves the dotted path with a join; the client matcher
  evaluates it against the entity cache for realtime freshness.
- **Virtualized relational window** — the **Archive** page pairs `useWindowQuery` with
  TanStack Virtual over 5,000 rows with relations (`assignee`, `team`, `labels`), keeping
  both DOM rows and fetched data blocks bounded.
- **Atomic multi-service transactions** — archiving an issue (`IssueDetail`), restoring an
  archived row (`Archive`), and creating an issue with labels (`NewIssueModal`) all commit
  multiple services atomically through `figbird.transaction()` + `feathersTransactions()`.
- **Windowed relations vs embed** — each team card shows both strategies for "top N per
  parent". "Recent" is `.related('recentIssues', i => i.orderBy(…).limit(5))`; "Spotlight" is
  `embed()` over server-maintained `team.spotlightIssueIds` resolved in one batched IN(...)
  fetch.
- **Cross-service activity** — the Activity panel starts three independent realtime queries
  in parallel via `useQueryResults` (comments, reactions, issues) and interleaves them
  chronologically by timestamp.
- **Per-record serialization, rebase & `confirmed`** — optimistic writes (`m.issues.patch`)
  serialize per record and rebase over responses and failures without locking the UI;
  cross-surface `useMutating` indicators pulse on both the detail header and the matching row
  in `IssueList`. Destructive Delete uses `m.issues.confirmed.remove()` to wait for the ack.
- **Global rollback & connection observability** — `LiveFeedback.tsx` subscribes to
  `figbird.events` to surface unawaited `mutate:error` rollbacks (skipping
  `isMutationSupersededError`) and socket reconnect sweeps.
- **Issue-local mutation queues** — one `defineMutationQueue` owns the task policy, with
  450ms title debouncing, patch coalescing, dependent create ordering, and reconnectable
  pause/retry/discard state across navigation.
- **Nested & two-hop junction relations** — comments nest
  `.related('reactions', r => r.related('user'))` with clickable toggles; issue labels resolve
  through `many(issues → issueLabels, issueLabels → labels)` and support both adding and
  removing junction rows live.
- **Route queries + hover prefetch** — `/issues/:id` declares its data once in `queries.ts`.
  The router runs those definitions through `prepare` during navigation and `prefetch` on
  issue-row hover, in parallel with loading the lazy screen chunk.

## Data shape

Nine services wired up relationally:

```
issues         ── creator      → users ── team → teams
               ├─ assignee     → users
               ├─ team         → teams
               ├─ issueLabels  → issueLabels ── label → labels
               ├─ labels       → issueLabels ── label → labels   (two-hop junction)
               ├─ tasks        → tasks ── assignee → users
               └─ comments     → comments
                                   ├─ author    → users
                                   └─ reactions → reactions ── user → users
archivedIssues ── assignee     → users
               ├─ team         → teams
               └─ labels       → issueLabels ── label → labels   (two-hop junction)
teams          ── members      → users
               ├─ spotlight    → issues   (embed: server-maintained id list)
               └─ recentIssues → issues   (windowed, per-team)
```
