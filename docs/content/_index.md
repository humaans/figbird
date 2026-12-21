---
title: 'Figbird'
draft: false
toc: true
---

# Figbird

A realtime, relational data layer for [React](https://reactjs.org/) + [Feathers](https://feathersjs.com/) applications. Used in production at [Humaans](https://humaans.io/).

Figbird keeps track of two things. **Each list remembers which rows the server returned.
Live queries that load full records share their values by service and id.**

Open issue 42 from a list and the detail can show its cached title immediately. Edit the
title and both views update. Opening issue 43 separately doesn't add it to the list, even
if it looks like a match. The server may have applied a filter you can't see.

When you close an issue, Figbird applies the write over the latest confirmed row. If the
server rejects it, Figbird drops that change and keeps intervening edits. Realtime events
can move rows in or out of a list. When Figbird can't tell which row belongs next, as
when a full page loses a row, it asks the server again.

## Why Figbird

- **Relational queries** — declare relations once, assemble live graphs with `.related()`
- **Live by default** — Figbird merges known changes and refetches uncertain results
- **Suspense-native** — cold reads suspend and warm reads render synchronously
- **Optimistic writes** — mutations update the UI immediately and roll back globally on error
- **Atomic transactions & autosave queues** — multi-record writes when you need them
- **Route preparation** — warm the exact queries a screen will read before navigation
- **Full TypeScript** — one schema drives inference across queries, relations, and writes
- **Framework-agnostic core** — use the same cache outside React for SSR, scripts, or tests

## Installation

```sh
pnpm add figbird
```

## Quick Start

Start with your configured Feathers client in `./feathers`. Define your services and relationships once.

```ts
// figbird.ts
import { Figbird, FeathersAdapter, createSchema, service, createHooks } from 'figbird'
import { feathersClient } from './feathers'

interface Issue {
  id: number
  title: string
  status: 'open' | 'closed'
  creatorId: number
}
interface User {
  id: number
  name: string
}
interface Comment {
  id: number
  issueId: number
  authorId: number
  body: string
}

export const schema = createSchema({
  services: {
    issues: service<{ item: Issue }>(),
    users: service<{ item: User }>(),
    comments: service<{ item: Comment }>(),
  },
  relationships: {
    issues: ({ one, many }) => ({
      creator: one({ sourceField: 'creatorId', destService: 'users' }),
      comments: many({ sourceField: 'id', destService: 'comments', destField: 'issueId' }),
    }),
    comments: ({ one }) => ({
      author: one({ sourceField: 'authorId', destService: 'users' }),
    }),
  },
})

export const figbird = new Figbird({
  adapter: new FeathersAdapter(feathersClient),
  schema,
})

// Pure, import-safe React bindings
export const {
  useQuery,
  useQueryResult,
  useQueries,
  useQueryResults,
  useWindowQuery,
  useMutations,
  useAction,
  useMutating,
  defineQuery,
  q,
} = createHooks(schema)
```

Read the open issues and their creators in one query. The first read suspends while it loads.

```tsx
// App.tsx
import { Suspense } from 'react'
import { FigbirdProvider } from 'figbird'
import { figbird, q, useAction, useMutations, useQuery } from './figbird'

function OpenIssues() {
  const issues = useQuery(q.issues.where({ status: 'open' }).related('creator'))
  const m = useMutations()
  const close = useAction((id: number) => m.issues.patch(id, { status: 'closed' }))

  return (
    <>
      {close.error && <p role="alert">{close.error.message}</p>}
      {issues.map(issue => (
        <div key={issue.id}>
          {issue.title} by {issue.creator?.name}
          <button disabled={close.pending} onClick={() => close.run(issue.id)}>
            Close
          </button>
        </div>
      ))}
    </>
  )
}

export function App() {
  return (
    <FigbirdProvider figbird={figbird}>
      <Suspense fallback="Loading…">
        <OpenIssues />
      </Suspense>
    </FigbirdProvider>
  )
}
```

Click **Close** and the issue leaves the open list immediately. The list owns the action
so it can show an error even after the row disappears. This example allows one close at a time.

`createHooks(schema)` has no runtime side effects. `<FigbirdProvider>` supplies the live instance, so tests, Storybook stories, and SSR requests can each inject their own `Figbird`.

# Core Concepts

## Schema

Your schema declares services, their TypeScript types, and how they relate. Everything else in Figbird is inferred from it — no codegen required.

```ts
import { createSchema, service, query } from 'figbird'

interface TaskService {
  item: Task
  query?: { completed?: boolean }
  create?: { title: string; completed?: boolean }
  patch?: { title?: string; completed?: boolean }
  methods?: {
    archive: (ids: string[]) => Promise<{ count: number }>
  }
}

const schema = createSchema({
  services: {
    tasks: service<TaskService>(),
    people: service<PersonService>().at('api/people'),
    jobs: service<{ item: Job }>()
      .at('api/jobs')
      .queries({
        getCheck: query<(input: { id: string }) => Promise<JobCheck>>(),
      }),
  },
  relationships: {
    // see Relations
  },
})
```

- Only `item` is required. Omitted payloads default to `Partial<item>` for `create`/`patch` and `item` for `update`.
- `.at(path)` maps a clean schema name (`people`) to a transport path (`api/people`). Builders (`q`, `m`, relations, `useMutating`) use schema names; low-level APIs (`useFeathers`, `queryDesc`, deprecated hooks) use transport paths.
- [`.operators()`](#custom-query-operators) declares how to handle custom find parameters. Use `.server()` on the service when all its finds and gets need server answers.
- If you already have a generated path-keyed catalog, select directly from it with `service.from`:

```ts
interface ApiCatalog {
  'api/people': PersonService
  'api/tasks': TaskService
}

const apiService = service.from<ApiCatalog>()

const schema = createSchema({
  services: {
    people: apiService('api/people'),
    tasks: apiService('api/tasks'),
  },
})
```

## Queries

Every query starts from `q.<service>` and reads like the request it makes:

```ts
q.issues                                        // find all (single server page)
q.issues.where({ status: 'open' })              // filtered
q.issues.where({ priority: { $gte: 50 } })      // comparison operators
q.issues.orderBy('updatedAt', 'desc').limit(30) // sorted + windowed
q.issues.get(id)                                // one record by id, GET /issues/:id when cold
q.issues.related('comments')                    // with relations
q.issues.get(id).where({ include: ['stats'] })  // ask the server again when this issue changes
q.issues.get(id).snapshot()                     // ignore live events, keep normal freshness rules
q.issues.where({ visibleTo: userId }).server()  // always refetch on realtime events
q.locations.all()                               // drain all pages, kept current by events
```

- **Build inline in render:** builders are immutable and keyed by a content hash, so `useQuery(q.issues.where({ status }))` needs no `useMemo` or dependency arrays.
- **Chaining `.where()`:** multiple `.where()` calls AND together (same-field conditions combine with `$and`). Fields autocomplete from `item`, while dotted paths (`'creator.teamId'`) and server operators (`$regex`) are also allowed. Scalar values match array fields too (Feathers/Mongo semantics).
- A plain `.get(id)` expects the record to exist. A missing record errors and a realtime deletion produces `ItemRemovedError`. Its data is typed `Item | null`. Use `.where(...).limit(1)` when zero matches are normal.
- A get with parameters sends them to the server. A change to that ID refetches the same request, even when its parameters look like row fields. An empty `.where({})` or one containing only undefined values keeps the plain get behaviour.

## Relations

Declare relations once in the schema, then pull them in with `.related()`:

```ts
const issue = useQuery(
  q.issues
    .get(id)
    .related('creator') // Issue['creator']: User | null
    .related('comments', c => c.orderBy('id', 'desc').related('author')),
)
```

Three helpers cover every relationship shape (`destField` defaults to `'id'`):

```ts
relationships: {
  issues: ({ one, many }) => ({
    // one: FK on parent -> User | null
    creator: one({ sourceField: 'creatorId', destService: 'users' }),

    // many: FK on child -> Comment[]
    comments: many({ sourceField: 'id', destService: 'comments', destField: 'issueId' }),

    // two-hop many (junction table) -> Label[] directly
    labels: many(
      { sourceField: 'id', destService: 'issueLabels', destField: 'issueId' },
      { sourceField: 'labelId', destService: 'labels' },
    ),
  }),
  people: ({ one }) => ({
    // two-hop one (chained lookup) -> JobRole | null
    jobRole: one(
      { sourceField: 'currentEmploymentId', destService: 'employments' },
      { sourceField: 'jobRoleId', destService: 'jobRoles' },
    ),
  }),
  teams: ({ embed }) => ({
    // embed: parent holds an ordered array of child ids -> Issue[]
    spotlight: embed({ sourceField: 'spotlightIssueIds', destService: 'issues' }),
  }),
}
```

- **Reverse first hop:** a two-hop `one` can start from an FK on the intermediate record, with a hop `query` selecting the current row: `{ sourceField: 'id', destService: 'employments', destField: 'personId', query: { isCurrent: true } }`. If several intermediate rows match, the first one wins, so make that hop selective.
- **Batched fetches:** A relation by id can reuse cached full rows. When it needs to fetch, Figbird loads each relation level with batched `IN (...)` queries (up to 100 ids per request; two hops for junctions), not one request per parent. The only exception is a windowed child relation like `.related('comments', c => c.limit(5))` — for large parent lists, prefer `embed` or windowing the child directly.
- **Live updates:** new comments, renamed users, or junction changes update the assembled result automatically.
- **Relational filters:** filter by a related entity's field with a dotted path:

```ts
q.issues.where({ 'creator.teamId': 5 })
```

Figbird can check a `one` relation locally when the related record has ordinary
fields. If the relation uses `.server()` or returns request-specific fields,
Figbird asks the server whether the parent still matches. The server also
decides filters on `many`, junction and `embed` paths.

## Suspense & loading

`useQuery` suspends on cold reads and throws cold errors to the nearest error boundary. Once data is cached, reads are synchronous:

```tsx
<ErrorBoundary fallback={<ErrorView />}>
  <Suspense fallback={<Skeleton />}>
    <IssueDetail id={id} />
  </Suspense>
</ErrorBoundary>
```

```tsx
function IssueDetail({ id }: { id: number }) {
  const issue = useQuery(q.issues.get(id).related('comments'))
  return <h1>{issue?.title}</h1>
}
```

How states transition:

1. **Cold mount** → suspends.
2. **Warm mount** → renders cached data immediately; revalidates in the background if past `staleTime`. A plain `.get(id)` and a `one` relation by id can use cached full rows. A `many` relation by foreign key still asks the server which records belong.
3. **Refetch with data on screen** → never suspends, and a failed refetch never throws. Previous data stays visible; use `useQueryResult` if you want to show `isFetching`, a background `error` (including `ItemRemovedError` if a `.get(id)` record is deleted while on screen), or call `refetch()`.
4. **Params change** → starts a new query key (suspends if cold). Wrap filter/tab state changes in React's `startTransition` to keep the current UI visible while loading — see [No-flash UI](#no-flash-ui).

```tsx
const { data: issue, error, isFetching, refetch } = useQueryResult(
  q.issues.get(id).related('comments'),
)
```

### Opting out of Suspense

Pass `{ suspense: false }` to `useQueryResult` for an explicit status union that never suspends or throws:

```tsx
const issues = useQueryResult(q.issues.related('creator'), { suspense: false })

if (issues.status === 'error') return <ErrorNote error={issues.error} />
if (issues.status !== 'success') return <Spinner />
return <List items={issues.data} />
```

### Skipping a query

```ts
// Either pass skip: true
const issue = useQuery(q.issues.get(id), { skip: id == null }) // Issue | null | undefined

// Or pass null with a defineQuery factory (avoids non-null assertions)
const issue = useQuery(id ? issueDetail({ id }) : null)
```

### Parallel queries

Two `useQuery` calls in the same component waterfall under Suspense. Use `useQueries` (or `useQueryResults`) to fetch independent roots in parallel:

```tsx
const [people, announcements] = useQueries([
  q.people,
  q.announcements.orderBy('createdAt', 'desc').limit(5),
])
```

Use `.related()` for connected data; only reach for `useQueries` for unrelated roots.

## Pagination & virtualized windows

### Infinite scroll: `.paginate()`

`.paginate()` accumulates pages into a single `data` array and adds pagination controls to `useQueryResult`:

```tsx
const { data, loadMore, hasMore, isLoadingMore, loadMoreError, total } = useQueryResult(
  q.issues
    .where({ status: 'open' })
    .orderBy('updatedAt', 'desc')
    .paginate({ pageSize: 25, includeTotal: true })
    .related('creator'),
)
```

- `loadMore()` appends the next page (no-op while loading or done; retries on `loadMoreError`).
- `refetch()` restarts from page 0 and drops later pages.

### Virtualized lists: `useWindowQuery`

For virtualizers (TanStack Virtual, React Window, etc.), pass the visible row range to `useWindowQuery` and read rows from the returned `ReadonlyMap<number, Item>`:

```tsx
const { data: rows, total, isFetching } = useWindowQuery(
  q.archivedIssues.orderBy('updatedAt', 'desc').related('assignee'),
  {
    range: { start: firstVisible, end: lastVisible + 1 }, // end-exclusive
    pageSize: 40,
    preloadPages: 1,
    maxPages: 5,
  },
)

const row = rows.get(index) // undefined while that block is loading
```

- Suspends only on the initial window; scrolling keeps the component mounted while new blocks load.
- Fetches visible + `preloadPages` blocks, assembles relations per block, and evicts distant blocks past `maxPages`.
- Offset services jump directly to any index; cursor services walk from the nearest cached cursor checkpoint.
- A confirmed deletion in a projected window leaves a gap at that index until the server refills the page. Render a placeholder when `rows.get(index)` is `undefined`, even after a failed refresh.
- Do not chain `.limit()`, `.skip()`, `.paginate()`, or `.all()` — `useWindowQuery` owns the window.

### Cursor pagination

Offset pagination (`$limit` / `$skip`) is the default. Opt services into cursor pagination once on `FeathersAdapter` — queries and hooks stay identical:

```ts
import { FeathersAdapter, cursorPagination, offsetPagination } from 'figbird'

const cursor100 = cursorPagination({
  maxPageSize: 100,
  cursorStability: 'ordering', // optional: allows local patches when sort/filter fields don't change
})

const adapter = new FeathersAdapter(feathers, {
  defaultPagination: cursor100,
  pagination: {
    'api/legacy-reports': offsetPagination(),
  },
})
```

The default mapping sends `{ $limit, $after, $total }` and reads `{ data, total?, hasNextPage, endCursor }`. For a different wire protocol, pass custom `query` and `pageInfo` callbacks to `cursorPagination({ query, pageInfo })`.

- Use `cursorStability: 'ordering'` for standard keyset cursors so value-only patches update locally without rebuilding the loaded pages. Leave it unset for opaque/snapshot cursors.
- `.all()` drains cursor chains automatically, capped at `maxPageSize`.

## Mutations

The write side is split into three focused tools:

1. **`m` (`useMutations()`)** — stateless write commands (`m.issues.patch(...)`, plus custom schema methods).
2. **`useAction(name?, fn)`** — per-button `pending` / `error` state around any async function.
3. **`useMutating(filter?)`** — live boolean for "is anything mutating this record / service / app right now?"

```tsx
function IssueToolbar({ issue }: { issue: Issue }) {
  const m = useMutations()
  const busy = useMutating({ service: 'issues', id: issue.id })

  const close = useAction('close', () => m.issues.patch(issue.id, { status: 'closed' }))
  const remove = useAction('delete', async () => {
    await m.issues.remove(issue.id)
    navigate('/')
  })

  return (
    <>
      <button onClick={close.run} disabled={busy}>
        {close.pending ? 'Closing…' : 'Close'}
      </button>
      <button onClick={remove.run} disabled={busy}>
        {remove.pending ? 'Deleting…' : 'Delete'}
      </button>
      {close.error && <span>{close.error.message}</span>}
    </>
  )
}
```

### Optimistic by default, `confirmed` to wait

Optimistic writes apply immediately. A rejection removes the failed change and leaves later edits on top of the latest confirmed row. Use `.confirmed` on critical surfaces where the UI should wait for the server response:

```ts
m.issues.patch(id, { status: 'closed' })       // optimistic (default)
m.policies.confirmed.create(policy)            // waits for server ack
```

- Both modes return a promise that resolves with the server response or rejects on failure. Await it in a `try` block, handle its rejection, or let `useAction` handle it.
- Writes to the same `(service, id)` run in call order; writes to different records run in parallel. If a `create` fails, later writes depending on it are cancelled.
- Optimistic `Date` values serialize as ISO strings to match server JSON; declare date fields as `string` on your `item` type.
- Listen for `mutate:error` on [`figbird.events`](#figbirdexplain-figbirdinspect--figbirdevents) to report failures after navigation. The write promise still rejects. Skip errors where `isMutationSupersededError(err)` is true: those writes were superseded and never reached the server.

### Creates and ids

Optimistic creates need a client-generated id so React keys, navigation, and realtime echoes share the same identity. If your backend assigns ids (e.g. auto-increment), use `.confirmed.create()`:

```ts
// Optimistic — you generate the id
const id = crypto.randomUUID()
void m.issues.create({ id, title: 'Ship it' }).catch(showError)
navigate(`/issues/${id}`)

// Confirmed — server generates the id
const created = await m.issues.confirmed.create({ title: 'Ship it' })
navigate(`/issues/${created.id}`)
```

Calling an optimistic `create` without an id throws synchronously.

### Per-call options

Pass an optional trailing options object when a call needs extra transport params or a custom optimistic projection:

- `params` — adapter params passthrough (e.g. `{ params: { query: { ... } } }`).
- `optimisticItem` — full replacement item for the local cache (creates, updates, patches).
- `optimisticPatch` — partial local fields when the wire payload differs from the item shape (updates, patches; mutually exclusive with `optimisticItem`).

If a write includes a nonempty `params.query`, Figbird returns the response to your
code and refreshes affected live reads. For example, a patch with `$select: ['id']`
can succeed without returning the name a list predicate needs. A plain create,
update or patch should return the complete record. An empty response or a response
with only the ID also triggers a refresh.

If an optimistic write succeeds with a partial response, existing views keep
the accepted edit while Figbird checks the full record. For example, if you
rename a person twice and the second rename fails, you still see the first
name you saved, even when the refresh fails. A new query waits for a complete
record before using those changes.

Optimistic edits update ordinary records immediately. A parameterised get, a
`$select` projection or a server-only list keeps its own server values until
the next read. A confirmed deletion removes the identified row from a live find
and updates its total, even if the refresh fails. In a paginated projection,
Figbird keeps the remaining rows and their corrected total together while
it reloads the pages. If the refresh fails, `loadMore()` retries those pages
before advancing.

### `useAction` rules

- `pending` counts overlapping runs; `error` and `data` clear when a new run starts.
- `run()` **never rejects** — errors land in `action.error`, so `onClick={action.run}` is always safe. Put success follow-ups (like `navigate('/')`) inside the action body: `await run()` resolves on failure too.
- Toggles and rapid clicks: the body closes over the render it was created in, so two quick clicks can both read the same `issue.status` and lose an update. Disable the button with `useMutating` while the record is busy, as in the example above.
- Runs inside a React async transition, so post-write navigation keeps the current UI on screen instead of flashing a fallback. Also works as a React 19 `<form action={submit.run}>`.
- Use a separate hook per row for independent pending states. If an optimistic write removes the row, keep the error handler mounted in the parent or use a global notification.

### Custom write methods

Declare non-CRUD write methods under `methods` in your schema and call them on `m`:

```ts
await m.notes.archive(['id-1', 'id-2']) // typed from schema
await m.notes.call('undeclared', arg)   // untyped escape hatch
```

Custom write methods show up in `useMutating` and DevTools, but Figbird does not guess how they change the cache — realtime events keep queries fresh (or call `figbird.refetch('notes')` if the service has no realtime).

## Transactions & autosave queues

### Atomic transactions

Use `figbird.transaction()` when multiple CRUD writes must commit or roll back as one server operation:

```ts
const figbird = useFigbird()

await figbird.transaction(tx => {
  tx.m.tasks.patch(taskId, { columnId: nextColumnId })
  tx.m.columns.patch(previousColumnId, { count: previousCount - 1 })
  tx.m.columns.patch(nextColumnId, { count: nextCount + 1 })
})
```

- The callback must be synchronous; all optimistic updates project and roll back together.
- Generate ids beforehand for creates (create parent records before children referencing them). Each `(service, id)` may appear once.
- Throws synchronously if the adapter doesn't configure an atomic transaction transport — Figbird never silently fakes transactions with sequential requests.

For Feathers, connect your server's transaction endpoint with `feathersTransactions()`:

```ts
const adapter = new FeathersAdapter(feathers, {
  transactions: feathersTransactions(), // defaults to 'api/transactions'
  // or: feathersTransactions({ serviceName: 'api/batch', params })
})
```

Your endpoint receives `create({ serial: true, calls: [[method, servicePath, ...args], ...] })` and must execute them atomically inside one DB transaction, returning `{ data: [{ status: 'fulfilled', value } | { status: 'rejected', reason }, ...] }`. Any rejected entry rejects with `FeathersTransactionError` and rolls back local optimistic state.

### Ordered autosave queues

Use a mutation queue when one screen streams ordered, debounced edits across related records (like a document or workflow editor):

```ts
const workflowSync = defineMutationQueue({
  schedule: op => (op.method === 'patch' ? { wait: 800, maxWait: 3200 } : { wait: 300 }),
  retry: 2,
})

function WorkflowEditor({ workflowId }: { workflowId: string }) {
  const sync = useMutationQueue(workflowSync, `workflow:${workflowId}`)
  // sync.m writes optimistically, coalesces consecutive patches to the same record,
  // and sends operations strictly in order.
  // Inspect sync.status / sync.pending / sync.error; call sync.flush(), sync.retry(), sync.discard().
}
```

- Pass a `(definition, key)` pair to reconnect to in-flight or paused work across remounts; omit the key for a component-owned queue that flushes on unmount.
- On a terminal error, the queue pauses with optimistic state intact until you call `sync.retry()` or `sync.discard()`.
- Queues are ordered, not atomic or durable: nothing survives a page reload, and unfinished keyed queues are detached after 5 minutes without an owner. Use a [transaction](#atomic-transactions) when writes must commit together.
- A numeric `retry` repeats updates, patches, removes, and creates that carry their id. Id-less creates and custom methods may already have been applied, so they only retry when a `retry` function returns `true` for them (only do that if the server handles them idempotently).
- Outside React, use `figbird.createMutationQueue(config)` and call `sync.detach()` when done.

## Custom method queries

For non-CRUD **read** methods on a service, declare them with `.queries({ name: query<Fn>() })` and read them through the normal query hooks:

```ts
const schema = createSchema({
  services: {
    jobs: service<{ item: Job }>()
      .at('api/jobs')
      .queries({
        getCheck: query<(input: { id: string; jobId: string }) => Promise<JobCheck>>(),
      }),
  },
})

const { q, useQuery, useQueryResult } = createHooks(schema)

function VerificationStatus({ id, jobId }: { id: string; jobId: string }) {
  const status = useQuery(q.jobs.getCheck({ id, jobId }))
  return <span>{status.stage} ({status.progress}%)</span>
}
```

How custom method queries work:

- **Same hooks & lifecycle:** works with `useQuery`, `useQueryResult` (including `{ suspense: false }`), `useQueries`, `defineQuery`, `prepare`, `prefetch`, `staleTime`, `gcTime`, and `retry`.
- **Shared by arguments:** structurally equal plain-data arguments share one cache entry and in-flight request.
- **Opaque, snapshot results:** responses are stored as-is (not normalized into the entity cache) and do not subscribe to realtime events. Refresh with `refetch()` or `figbird.refetch('jobs')`.
- **Reads only:** use `m` for writes or side-effecting custom methods.

## Preparation & prefetching

Start queries before a screen mounts so navigations render immediately without a fallback.

### `defineQuery`

Wrap a query builder in a reusable, args-keyed factory. Add an optional [Standard Schema](https://github.com/standard-schema/standard-schema) validator (Zod, Valibot, ArkType…) when inputs come from URL params:

```ts
export const issueDetail = defineQuery(
  z.object({ id: z.coerce.number().int().positive() }),
  ({ id }) => q.issues.get(id).related('creator').related('comments'),
)

// Validates/coerces immediately and returns an inert request
const request = issueDetail({ id: '42' })
```

Pass the same request to `figbird.prepare(request)`, `figbird.prefetch(request)`, or `useQuery(request)` — they all share the same cache entry. Argumentless definitions (`defineQuery(() => q.roles.all())`) can be passed directly without calling them.

### `prepare` (routers)

Starts a query and returns `{ key, promise, release }`:

```ts
const prepared = figbird.prepare(issueDetail({ id: 42 }))
await prepared.promise // optional — wait before committing navigation
// Keep the handle alive until the destination screen mounts, then:
prepared.release()
```

- Routers can hold the handle without awaiting `prepared.promise` — failed preparations won't trigger unhandled promise rejections, while awaiting `prepared.promise` still rejects normally.
- If an active `prefetch()` already warmed the query, `prepare()` adopts it without refetching.

### `prefetch` (hover / speculative)

Fire-and-forget warming with an auto-releasing pin (default `staleTime`: 30s):

```tsx
<Row onMouseEnter={() => figbird.prefetch(issueDetail({ id: issue.id }))} />
```

Safe to call repeatedly — calls within `staleTime` are no-ops.

## Realtime & caching

### Which requests can share data?

To preload a picker, give the shell and the picker the same query.

```ts
const allUsers = defineQuery('allUsers', () => q.users.all())
const prepared = figbird.prepare(allUsers) // at app startup
// In the picker component, read useQuery(allUsers).
// Release the pin with prepared.release() when the shell unmounts.
```

| After preparing `q.users.all()` | What happens while the result is fresh |
| --- | --- |
| `useQuery(q.users.all())` | Reuses the same list, including its membership and order |
| `useQuery(q.users.get(7))` | Can show user 7 immediately if the list contains that row |
| `useQuery(q.users.get(7).where({ include: ['reports'] }))` | Fetches its own answer and keeps it separate from the plain user |
| `useQuery(q.users)` | Requests its own list, subject to the server's default page size |
| `useQuery(q.users.where({ active: true }))` | Requests its own membership, even if all active users are cached |

A plain `.get(id)` or an exhaustive lookup by a fixed set of ids can start from cached
full rows. Ordinary filters, local predicates and pagination still return full rows.
If a custom operator changes the meaning of the id filter, Figbird asks the server
for the matching rows.

Parameterised gets, `$select`, `.server()` and finds with server-only keys keep
their fields private to the query. For example, a list with `include: ['reports']`
declared as a server input cannot overwrite or preload a plain get. This also
applies when a server filter only changes which rows match. A `.snapshot()` read
keeps its result fixed until you refresh it.

### What changes after an event?

Figbird subscribes once per active service. It evaluates the root and each relation separately.

- **`local-exact`** — the client can maintain the complete result for this filter. Closing a shown issue removes it from a complete list of open issues.
- **`server-window`** — the server owns the page boundary. A title edit can update a row in place if its position and membership stay the same. Losing a row on a full page usually calls for a refetch. A remote change keeps the page together while it reloads. Your own optimistic removal hides the row immediately.
- **`server-authoritative`** — the answer depends on server logic such as an unregistered `$regex`, a `$select` projection or an explicit `.server()`. Relevant events trigger a refetch.

`figbird.explain(query)` describes the query before it runs. The response matters too.
Even a plain find may return only one page. If a complete `.all()` response includes a row the local
filter rejects, Figbird defers to the server for that cached query. Use `figbird.inspect()`
to see the running queries.

```ts
figbird.explain(q.issues.where({ title: { $regex: term } }).limit(30).related('comments'))
```

### Common query & cache controls

- **`.server()`** — force server-authoritative refetching on realtime events (for computed fields, permissions, or server-only params). Works on both finds and `.get(id)`.
- **`.snapshot()`** — ignore live events for the query and its relations. A new reader can still revalidate stale data and `refetch()` can refresh it. Use `staleTime: Infinity` for readers that should skip age-based refreshes. Readers of the same snapshot share any refresh. For a historical view, request a specific revision from your backend.
- **`.all()`** — drain every page instead of stopping at the server's default page cap.
  - The list is complete for its filter, so realtime events keep it current locally (rows joining, leaving and re-sorting) with no refetch, as long as the client can evaluate the filter and sort.
  - A narrower filter or a page is a separate list and fetches its own membership.
  - A plain `.get(id)` can start from a cached full row and revalidate per `staleTime`.
  - An idle `.all()` expires with `gcTime` like any other query; to keep it loaded, hold `figbird.prepare(figbird.q.locations.all())` and release it when you no longer need it.
- **`staleTime`** — how long successful data stays fresh before a new mount revalidates in the background (default: **5 minutes**). Set globally on `new Figbird({ staleTime })` or per hook (`useQuery(q.roles, { staleTime: Infinity })`, or `0` to revalidate every mount).
- **`retry` & `retryDelay`** — failed network/timeout/`408`/`429`/`5xx` fetches retry 3 times with exponential backoff (1s, 2s, 4s, max 30s). Other `4xx` errors fail immediately. Pass `retry: false` to disable, or `retry: Infinity` to keep retrying while the query is mounted, prepared or prefetched. A suspended render that hasn't committed gets up to its 5-minute render lease, then its boundary sees the error.
- **`gcTime` & `dispose()`** — idle queries stay cached for **30 minutes** by default (`gcTime`). Call `figbird.dispose()` when tearing down an instance (SSR requests, logout, tests) to clean up subscriptions and timers.
- **`figbird.refetch(service?)`** — refresh after out-of-band server changes without realtime events. Refreshing one service also rechecks live queries whose dotted filters depend on that service.

Event-driven refetches are automatically throttled (`reconcileCooldown`, default 2s: the first event refetches immediately, later events within the cooldown coalesce into one trailing refetch), paused while the browser tab is hidden (catching up when it becomes visible again), and staggered after reconnects (`reconnectJitter`, default `[0, 3000]` ms).

## Backend integration

Configure these once on `Figbird` or `FeathersAdapter` when your backend has custom behavior:

### Default sort & value comparison

If your backend applies a default sort to unsorted queries (or sorts `null`s last like Postgres), declare it so local window merges match server order:

```ts
import { Figbird, compareValues } from 'figbird'

const figbird = new Figbird({
  adapter,
  schema,
  defaultSort: { createdAt: -1, id: -1 },
  // Optional: Postgres-style nulls-last comparison
  compare: (a, b) => (a == null ? (b == null ? 0 : 1) : b == null ? -1 : compareValues(a, b)),
})
```

### Custom query operators

An ordinary find key describes a field on a row. Declare exceptions on the service,
using exactly the keys the server accepts. An unfamiliar `$` operator already
triggers a refetch. A plain key such as `include` needs an explicit declaration.

```ts
type Person = { id: number; status: 'active' | 'archived'; name: string }
type PeopleQuery = { status?: Person['status'] | 'all'; include?: string[] }

const schema = createSchema({
  services: {
    people: service<{ item: Person; query: PeopleQuery }>()
      .at('api/people')
      .operators({
        status: 'server',
        include: 'server',
        $prefix: prefix => person => person.name.startsWith(String(prefix)),
      }),
    reports: service<ReportService>().server(),
  },
})
```

Each key takes either `'server'` or a function. Both leave the request unchanged.
With `status: 'server'`, Figbird asks the server to refresh any live find that
filters on `status`, whether the value is `'all'` or `'active'`. A find using only
`name` still matches rows locally.

- `q.people.where({ status: 'all' }).limit(0)` refetches its count on changes.
  This works even if the query has never returned a row.
- `q.people.where({ $prefix: 'A' }).all()` can add Ada from a create event.
  Supply a predicate only when it reproduces the server's test exactly. Its first
  argument is the operand, and its optional second argument gives the service
  path as `{ serviceName }`. The returned predicate receives a row.
- `q.reports.all()` and `q.reports.get(id)` refetch on relevant events.
  Use a service-wide declaration for computed results or permission rules that apply
  even without filters. A single query can still opt in with `q.people.server()`.

Service rules apply to each node independently, including related queries. A local
operator runs only at the top level. A custom key inside `$or` or `$and` defers to
the server. Built-in keys such as `$select` and `$limit` keep their usual meanings.
Snapshots still ignore events. Computed results need an event on their service when
upstream data changes.

A custom predicate may read any field. Figbird waits for a complete row before
calling it on an optimistic create or a patch without a cached base. Supply a
complete `optimisticItem` to evaluate the predicate immediately. Patches over
an existing complete row still update locally.

#### Upgrading to 0.27

You can remove `.server()` from gets that always send parameters
and `server: true` from equivalent legacy `useGet` calls. Keep it if the query can be
empty and even the plain get requires the server. A parameterised get now needs its
own request even when the cached row happens to match.

Move each `FeathersAdapter` operator's `byService` entries to the schema. For example,
reuse the function from `operators.$asOf.byService['api/job-roles']` like this.

```ts
const apiService = service.from<ApiSchemaTypes>()
const jobRoles = apiService('api/job-roles').operators({ $asOf: jobRoleAsOf })
```

Keep global functions on the adapter, as in
`new FeathersAdapter(feathers, { operators: { $tenant: tenantOperator } })`.
The schema takes precedence for the same service and key. The adapter no longer
accepts `byService`. Use `CustomOperator` for a function in place of
`CustomOperatorRegistration`. Custom adapters expose global names through
`customOperators` and can remove `customOperatorsFor`.

### How Figbird compares versions of a row

The Feathers adapter reads `updatedAt` or `updated_at` by default. It compares dates and
date strings at millisecond precision. If a realtime patch or update has the same timestamp
as the cached row but different values, Figbird asks the server. An identical echo needs no
extra read to settle the tie.

For a given ID, timestamps must never go backwards. Figbird can discard a row with an older
timestamp even on a refetch. If your service already returns an increasing numeric version
on reads, writes and events, you can use `updatedAtField: 'rowVersion'` instead. The value
must be a JavaScript number within the safe integer range. This orders changes to one row.
The server still decides which rows belong on a page.

### Invalidation-only realtime events

An event containing only `{ id }` (for `created`/`updated`/`patched`) is automatically treated as an invalidation rather than overwriting the cached entity. For custom marker payloads, pass `isInvalidationEvent`:

```ts
const adapter = new FeathersAdapter(feathers, {
  isInvalidationEvent: ({ type, item }) =>
    type !== 'removed' && typeof item === 'object' && item !== null && '_invalidation' in item,
})
```

### Custom connection detection (`connectionEvents`)

If your app runs HTTP requests separately from an authenticated realtime socket (for example, waiting for a `notification-ready` event before treating a reconnect as ready), wrap or replace `FeathersAdapter`'s built-in socket detection:

```ts
const adapter = new FeathersAdapter(feathers, {
  connectionEvents: (handler, defaultSubscribe) => {
    let reconnecting = false
    const unsubDefault = defaultSubscribe(event => {
      if (event.type === 'disconnected') {
        reconnecting = false
        handler(event)
      } else if (event.type === 'reconnected') {
        reconnecting = true
      } else if (event.type !== 'connected') {
        handler(event)
      }
    })
    const onReady = () => {
      handler({ type: reconnecting ? 'reconnected' : 'connected' })
      reconnecting = false
    }
    feathers.io.on('notification-ready', onReady)
    return () => {
      feathers.io.off('notification-ready', onReady)
      unsubDefault()
    }
  },
})
```

### Continuity (skipping unnecessary reconnect refetches)

By default, every reconnect refetches active realtime queries. If your backend tracks an event sequence and can tell whether anything was missed, pass `continuity`:

```ts
const figbird = new Figbird({
  adapter,
  schema,
  continuity: {
    // Return false only when no realtime events were missed; anything else sweeps
    missedEventsOnReconnect: ({ connectionId }) => sequence.missedSinceLastSync(connectionId),
    // Trigger a sweep when a gap is detected while still connected
    onMissedEvents: listener => sequence.onGap(listener),
  },
})
```

# Guides

## No-flash UI

Because changing query params switches to a new query key (which suspends if cold), combine React's `useTransition` with Figbird's three small helpers to keep transitions smooth:

```tsx
// 1. Filters / tabs / sort: wrap updates in a React transition
const [isPending, startTransition] = useTransition()
const onSelectTab = next => startTransition(() => setTab(next))

// 2. Search inputs: debounce directly into a transition
const search = useDebouncedTransition(input.trim(), 250)

// 3. First loads: delay skeletons so fast loads (<250ms) never flash
<Suspense fallback={<DelayedFallback delay={250}><Skeleton /></DelayedFallback>}>
  <Results search={search} />
</Suspense>

// 4. Background spinners: only show if fetching lasts >300ms, hold for >=800ms
const showSpinner = useDelayedFlag(isFetching, 300, 800)
```

When navigating between detail pages of the same type (`issue/1` → `issue/2`), key the `<Suspense key={issueId}>` boundary so each record gets its own clean transition.

## Instant navigation

Start data and lazy route code in parallel so navigation latency is `max(chunk, data)` instead of `chunk + data`:

```ts
// 1. Shared query definition
export const issueDetail = defineQuery(({ id }: { id: number }) =>
  q.issues.get(id).related('creator').related('labels'),
)

// 2. Route config (illustrative; the shape depends on your router): the router calls
//    figbird.prepare() for these queries while it loads the lazy chunk
{
  path: '/issues/:id',
  resolver: () => import('./IssueDetail'),
  queries: ({ params }) => [issueDetail({ id: Number(params.id) })],
}

// 3. Optional hover prefetch makes clicking instant
<Row onMouseEnter={() => figbird.prefetch(issueDetail({ id }))} />

// 4. Screen reads synchronously from the warmed cache
const issue = useQuery(issueDetail({ id }))
```

## Using outside React

The core instance mirrors the React hooks (`q`, `query`, `m`, `prepare`, `prefetch`, `transaction`):

```ts
const figbird = new Figbird({ adapter, schema })

const input = figbird.q.issues.where({ status: 'open' }).related('creator')
const prepared = figbird.prepare(input)
try {
  await prepared.promise
  const { data } = figbird.query(input).getSnapshot()
  console.log(data)
} finally {
  prepared.release()
}
```

For schema-less usage, use transport-path descriptors directly: `figbird.queryDesc({ serviceName: 'tasks', method: 'find', params })` and `figbird.mutateDesc({ serviceName: 'tasks', method: 'patch', id, data })`.

## Testing

`figbird/testing` ships an in-memory, Feathers-compatible client so tests run against real Figbird caching, relations, realtime events, and optimistic rollbacks:

```ts
import { mockFeathers } from 'figbird/testing'

const feathers = mockFeathers(
  { issues: { data: { 1: { id: 1, title: 'Ship it', status: 'open' } } } },
  { queryAwareFind: true },
)
const figbird = new Figbird({ adapter: new FeathersAdapter(feathers), schema })

// Render under <FigbirdProvider figbird={figbird}>
// Simulate server events:
feathers.service('issues').emit('patched', { id: 1, status: 'closed' })
// Assert network calls:
feathers.service('issues').counts.find
```

## Custom adapters

Figbird works with any service-oriented REST, WebSocket, or RPC backend by implementing the `Adapter` interface (see [`lib/adapters/feathers.ts`](https://github.com/humaans/figbird/blob/master/lib/adapters/feathers.ts) as a reference):

- **Required:** `find`, `findAll`, `get`, `mutate`, `matcher`, `getId`, `isItemStale`, `emptyMeta`, `findMeta`, `itemAdded`, `itemRemoved`.
- **Optional capabilities:**
  - `subscribe(serviceName, handlers)` — emit `created` / `updated` / `patched` / `removed` realtime events.
  - `subscribeToConnectionEvents` (or `subscribeToReconnect`) — trigger reconnect sweeps and connection telemetry.
  - `call(serviceName, method, args)` — custom read methods (falls back to `mutate`).
  - `pageSource(serviceName)` — native cursor pagination.
  - `transaction(operations)` — atomic multi-operation server commits. Each `AdapterTransactionOperation` carries `serviceName`, `method` (`create`/`update`/`patch`/`remove`), and `args`. Execute them in order inside one server transaction, resolve after commit with one result per operation in the same order (a wrong result count rejects), and roll back every write on any failure. Never emulate it with separate requests or `Promise.all`.
  - `isRetryableError`, `findByIds`, `isIdField`, `isInvalidationEvent`.

## Comparison

- **TanStack Query** — caches arbitrary async functions by opaque keys, so keeping copies in sync means invalidating keys after mutations. Figbird shares full rows by service and id. Each list keeps its own membership. Choose TanStack for heterogeneous APIs without realtime; choose Figbird for service-shaped apps with live updates.
- **React Server Components** — great for request-scoped, document-like pages. Figbird is for long-lived interactive workspaces where edits from teammates should appear without navigating. They compose well together.
- **Relay + GraphQL** — gives you a normalized store via a GraphQL server, compiler, and fragments. Figbird gives you a normalized relational store directly on your existing services using plain TypeScript inference, with realtime built in.
- **Zero (sync engines)** — syncs a local replica via Postgres logical replication and custom infrastructure. Figbird works with your existing backend, adopts incrementally screen by screen, and handles server-only logic (search, permissions) naturally via `.server()` refetching.

# API Reference

## Querying

### `q`

Read builder proxy (`q.<service>` or `q(serviceName)`), also on `figbird.q`.

| Method | Description |
| --- | --- |
| `.where(filters)` | Filter records (chainable; ANDs conditions) |
| `.orderBy(field, dir?)` | Add sort clause (`'asc'` or `'desc'`) |
| `.limit(n)` / `.skip(n)` | Window results (`$limit` / `$skip`) |
| `.get(id)` | Read one record by id. A cold read calls `GET /:service/:id` |
| `.related(name, refine?)` | Attach a schema relation (optionally filter/sort/nest) |
| `.paginate({ pageSize, includeTotal? })` | Infinite-scroll page accumulator |
| `.server()` | Always refetch on realtime events (works on finds and `.get()`) |
| `.snapshot()` | Ignore realtime events. New readers can still revalidate stale data |
| `.all()` | Drain all pages for this filter, then maintain that list |
| `.<customQuery>(...args)` | Call a read declared with `service().queries(...)` |

### `useQuery` & `useQueryResult`

```ts
const data = useQuery(input, { skip?, staleTime? })
const { data, error, isFetching, refetch } = useQueryResult(input, { skip?, staleTime? })
const tagged = useQueryResult(input, { suspense: false, skip?, staleTime? })
// tagged: { status: 'idle' | 'loading' | 'success' | 'error', data, error, isFetching, refetch }
```

Paginated builders add `{ loadMore, hasMore, isLoadingMore, loadMoreError, total }` to `useQueryResult`. `input` accepts a builder, a `defineQuery` request, an argumentless definition, or `null` (skips). `suspense` must stay static per call site.

### `useQueries` & `useQueryResults`

```ts
const [issues, users] = useQueries([q.issues, q.users], { staleTime? })
const [{ data: issues }, { data: users, isFetching }] = useQueryResults([q.issues, q.users], { staleTime? })
```

Parallel Suspense reads for independent roots; returns a typed tuple matching the input array.

### `useWindowQuery`

```ts
const { data, total, error, isFetching, refetch } = useWindowQuery(input, {
  range: { start, end }, // end-exclusive row indexes
  pageSize: 40,
  preloadPages?: 1,
  maxPages?: 5,
  suspense?: true,
  skip?: false,
  staleTime?,
})
```

Returns `data` as `ReadonlyMap<number, Item>`. Suspends on initial load; stays mounted on scroll.

## Writing

### `m` & `useMutations`

```ts
const m = useMutations() // or figbird.m outside React

m.notes.create(data, options?)      // options: { params?, optimisticItem? }; pass an array to create in batch
m.notes.update(id, data, options?)  // options: { params?, optimisticItem?, optimisticPatch? }
m.notes.patch(id, data, options?)   // options: { params?, optimisticItem?, optimisticPatch? }
m.notes.remove(id, options?)        // options: { params? }
m.notes.archive(...args)            // typed custom write method from schema
m.notes.call(method, ...args)       // untyped custom method
m.notes.confirmed                   // non-optimistic variant (waits for server ack)
```

Callable dynamically via `m(serviceName)`.

### `useAction`

```ts
const action = useAction(fn)
const action = useAction('label', fn) // labels action:* events in DevTools

action.run(...args) // Promise<void> — never rejects
action.pending      // boolean (counts overlapping runs)
action.error        // Error | null
action.data         // T | null
action.reset()      // reset error/data
```

### `useMutating`

```ts
useMutating()                                  // any mutation in flight
useMutating({ service, id?, method? })         // scoped boolean (service uses schema name)
```

### `figbird.transaction`

```ts
await figbird.transaction(tx => {
  tx.m.issues.patch(issueId, { status: 'closed' })
  tx.m.comments.confirmed.patch(commentId, { body: 'Done' })
}) // Promise<void>
```

### `defineMutationQueue`, `useMutationQueue` & `figbird.createMutationQueue`

```ts
const policy = defineMutationQueue({ schedule?, retry?, retryDelay? })
const queue = useMutationQueue(policy?, key?)            // in React
const queue = figbird.createMutationQueue(config?)       // outside React (call queue.detach())
// queue: { m, status, pending, error, flush(), retry(), discard() }
```

## Preparation & UI helpers

### `defineQuery`

```ts
defineQuery(build)
defineQuery(argsSchema, build)          // Standard Schema validator
defineQuery(name, build)                // optional display name for errors/DevTools
defineQuery(name, argsSchema, build)
```

Exported both from `createHooks(schema)` (schema-typed) and standalone from `'figbird'`. Use `AnyQueryInput<typeof schema>` to type router adapter boundaries.

### `figbird.prepare` & `figbird.prefetch`

```ts
const { key, promise, release } = figbird.prepare(input, { staleTime? })
figbird.prefetch(input, { staleTime? }) // default staleTime: 30_000 ms
```

### `useDebouncedTransition`, `DelayedFallback` & `useDelayedFlag`

```tsx
const debounced = useDebouncedTransition(value, delayMs)
<DelayedFallback delay={250}><Skeleton /></DelayedFallback>
const showSpinner = useDelayedFlag(isFetching, delayMs, minVisibleMs)
```

## Setup

### `createSchema` & `service`

```ts
const schema = createSchema({
  services: {
    notes: service<NoteService>().at('api/notes').queries({
      summary: query<() => Promise<NoteSummary>>(),
    }),
  },
  relationships: {
    notes: ({ one, many, embed }) => ({ /* ... */ }),
  },
})
```

### `Figbird`

```ts
const figbird = new Figbird({
  adapter,
  schema?,
  staleTime?,          // default: 5 * 60_000 (5 min)
  gcTime?,             // default: 30 * 60_000 (30 min)
  eventBatchInterval?, // default: 100 ms (0 disables batching)
  reconcileCooldown?,  // default: 2000 ms (0 disables)
  retry?,              // default: 3 (false disables, Infinity retries while in use)
  retryDelay?,         // number or (attempt, error) => ms
  reconnectJitter?,    // default: [0, 3000] ms (0 disables)
  visibility?,         // custom VisibilitySource (defaults to document)
  continuity?,         // ContinuitySource for skipping reconnect sweeps
  defaultSort?,        // backend default ordering for unsorted windows
  compare?,            // custom ascending value comparator
  devtools?,           // default: true; set false to disable browser DevTools bridge
})
```

| Member | Description |
| --- | --- |
| `q` / `m` | Schema-typed read and write proxies |
| `query(input)` / `window(input, { pageSize, preloadPages, maxPages })` | Non-React query and window refs (all three window options are required here) |
| `prepare(input, opts?)` / `prefetch(input, opts?)` | Route preparation and hover prefetching |
| `transaction(fn)` / `createMutationQueue(cfg?)` | Atomic transactions and serial write queues |
| `refetch(service?)` | Manual refetch for one service or the whole store |
| `mutating` | Synchronous active-mutation tracker (`subscribe`/`getSnapshot`) |
| `explain(input)` / `inspect()` / `events` | Static classification, live snapshot, and observability stream |
| `queryDesc(desc, cfg?)` / `mutateDesc(desc)` / `call(...)` | Low-level transport-path APIs (no schema required) |
| `getState()` / `subscribeToStateChanges(fn)` | Raw internal state including cached entities, for debugging only (shapes may change between versions) |
| `dispose()` | Release cache, timers, realtime/connection subscriptions, and DevTools |

### `FeathersAdapter` & `feathersTransactions`

```ts
const adapter = new FeathersAdapter(feathersClient, {
  idField?,                        // string or item => id (default: id || _id)
  idFieldName?,                    // field name when idField is a function
  batchGets?,                      // boolean or service path predicate (default false)
  updatedAtField?,                 // string or item => timestamp (default: updatedAt || updated_at)
  defaultPageSize?,                // default $limit on find
  defaultPageSizeWhenFetchingAll?, // default $limit on .all()
  defaultPagination?,              // cursorPagination(...) or offsetPagination()
  pagination?,                     // per-service-path pagination overrides
  operators?,                      // global operator functions
  isInvalidationEvent?,            // identify custom invalidation-only realtime payloads
  connectionEvents?,               // wrap or replace built-in socket connection detection
  transactions?,                   // feathersTransactions({ serviceName?, params? })
})
```

For pages that mount or refresh several `.get(id)` queries together, enable batching on services where `find` by ID returns the same fields and enforces the same permissions as `get`.

```ts
const adapter = new FeathersAdapter(feathersClient, {
  batchGets: path => path === 'people',
})
```

Plain gets queued together on that service share an `$in` lookup. Large batches can span several requests. A lone get or a get with filters or extra params goes directly to `get`. If the lookup fails or leaves out an ID, Figbird calls `get` for each unresolved ID so its own result or error reaches the caller.

If a custom operator changes the meaning of the ID filter, Figbird sends
individual gets even with batching enabled. It also avoids using that filter
to confirm deletions when an `.all()` result changes.

Typed `@feathersjs/feathers` v4 and v5 `Application` instances (including partial-CRUD services) are directly assignable to `new FeathersAdapter(feathersClient)` without casts or wrappers.

### `createHooks` & `FigbirdProvider`

```ts
// Standard usage
export const { useQuery, useQueryResult, useMutations, useAction, useMutating, q, defineQuery } =
  createHooks(schema)

// Optional 2nd/3rd generics for adapter params and custom useFeathers() client typing
export const hooks = createHooks<typeof schema, FeathersAdapter, MyFeathersApp>(schema)
```

Wrap your React tree in `<FigbirdProvider figbird={figbird}>`. The provider instance must use the same `schema` object passed to `createHooks`. Inside components, `useFigbird()` returns the provider's instance (for `transaction`, `prefetch`, `refetch`, and so on).

For SSR, create one instance per request, stream with `renderToPipeableStream` (`renderToString` can't wait on Suspense and renders only fallbacks), and call `figbird.dispose()` afterward. The server's cache isn't handed to the client, so the client refetches during hydration.

## Observability & escape hatches

### Browser DevTools extension

Build the Chrome/Firefox DevTools extension locally with `npm run devtools:build` (outputs `extensions/build/chrome` and `extensions/build/firefox`) or package archives with `npm run devtools:package`. Load unpacked in Chrome (`chrome://extensions`) or temporarily in Firefox (`about:debugging`).

DevTools stays dormant (zero history retained) until you open the **Figbird** panel. Pass `devtools: false` to `new Figbird(...)` to disable browser DevTools registration entirely.

### `figbird.explain`, `figbird.inspect` & `figbird.events`

```ts
figbird.explain(builderOrRequest) // static classification per node (no fetching)
figbird.inspect()                 // read-only snapshot of active queries

const unsub = figbird.events.subscribe(event => {
  // 'fetch:start' | 'fetch:end' | 'fetch:error' | 'realtime' | 'reconcile:started'
  // | 'mutate:start' | 'mutate:end' | 'mutate:error' | 'mutate:rollback'
  // | 'read:start' | 'read:end' | 'read:error'
  // | 'action:start' | 'action:end' | 'action:error'
  // | 'connection:connected' | 'connection:disconnected' | 'connection:reconnected' ...
})
```

### `useFeathers`

Escape hatch to access the underlying Feathers client directly:

```ts
const feathers = useFeathers()
await feathers.service('api/notes').get('1')
```

Typed from your schema (including custom `methods` and multi-row `patch(null, ...)` / `remove(null, ...)`), or as your custom application type when passed as the 3rd generic to `createHooks`.

## Deprecated hooks

Still supported for gradual migration; prefer `useQuery`, `m`, `useAction`, and `useMutating` for new code.

### `useMutation`

```ts
const m = useMutation(servicePath) // non-optimistic; { create, update, patch, remove, status, data, error }
```

### `useFind` & `useGet`

```ts
const { data, meta, status, isFetching, error, refetch } = useFind(servicePath, params)
const { data, status, isFetching, error, refetch } = useGet(servicePath, id, params)
```

Accepts Feathers params plus Figbird options: `skip`, `realtime` (`'merge' | 'refetch' | 'disabled'`), `fetchPolicy` (`'swr' | 'cache-first' | 'network-only'`), `retry`, `retryDelay`, `allPages`, `matcher`, and `matcherKey`.
