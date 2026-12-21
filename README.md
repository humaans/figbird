# Figbird

A realtime, relational data layer for React + Feathers applications. Used in production at [Humaans](https://humaans.io/).

**Declare the data your screen needs.** Figbird fetches the window you're looking at
and the related records you asked for. Open a record you've already loaded and it's
there instantly. Figbird keeps everything fresh as you and others make changes.
When it can't tell what belongs on screen, it asks the server.

Each list remembers which rows the server returned. Live queries share full records by
service and id.

Open issue 42 from a list and the detail can show its cached title immediately. Edit the
title and both views update. Opening issue 43 separately doesn't add it to the list, even
if it looks like a match. The server may have applied a filter you can't see.

When you close an issue, Figbird applies the write over the latest confirmed row. If the
server rejects it, Figbird drops that change and keeps intervening edits. Realtime events
can move rows in or out of a list. When Figbird can't tell which row belongs next, as
when a full page loses a row, it asks the server again.

## Install

```sh
pnpm add figbird
```

## Usage

Start with your configured Feathers client in `./feathers`. Define your services and relationships once.

```ts
// figbird.ts
import { Figbird, FeathersAdapter, createSchema, service, createHooks } from 'figbird'
import { feathersClient } from './feathers'

type Issue = { id: number; title: string; status: 'open' | 'closed'; creatorId: number }
type User = { id: number; name: string }

const schema = createSchema({
  services: {
    issues: service<{ item: Issue }>(),
    users: service<{ item: User }>(),
  },
  relationships: {
    issues: ({ one }) => ({
      creator: one({ sourceField: 'creatorId', destService: 'users' }),
    }),
  },
})

export const figbird = new Figbird({ adapter: new FeathersAdapter(feathersClient), schema })
export const { q, useQuery, useMutations, useAction } = createHooks(schema)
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

A new reader can use cached data immediately. If the result is over five minutes old,
the reader revalidates it in the background by default. To warm a screen ahead of time, pass the same query to `figbird.prepare`
and `useQuery`. For example, `q.users.all()` loads every page of users. A plain `q.users`
is a separate request that can stop at the server's page limit.

## When the server decides

A plain `q.users.get(id)` can reuse a user from a list. Add request parameters,
as in `q.users.get(id).where({ include: ['reports'] })`, and Figbird asks the
server for that answer again when the user changes.

For lists, declare custom query keys once in the schema. Here the server computes
search results, while Figbird can check a title prefix on each incoming issue.

```ts
const issues = service<{ item: Issue }>().operators({
  search: 'server',
  $prefix: prefix => issue => issue.title.startsWith(String(prefix)),
})
```

Use `service<ReportService>().server()` when every read depends on server logic.
The same rules apply when a service appears in a relation.
Keep predicates shared by all services on the adapter. In 0.27, move each
`byService` entry to the corresponding service's `.operators()` declaration.

Ordinary rows are shared by ID. A parameterised get, a `$select` projection, or
a query with server-only inputs keeps its response to itself. For example, a
list with computed fields cannot overwrite the user shown by `q.users.get(id)`.
An optimistic edit updates the ordinary user immediately. The computed list
keeps its own values until the server confirms the change.

## Features

- **Relational queries** — declare relations once, `.related()` assembles live entity graphs
- **Live queries** — results update as records are created, modified, or removed
- **Suspense-native** — loading states live in boundaries, not branches
- **Optimistic mutations** — apply immediately, or use `.confirmed` to wait for the server
- **Atomic transactions** — commit CRUD writes together through an adapter with server transaction support
- **Ordered autosave queues** — buffer and merge edits across related records without losing optimism
- **Prepare & prefetch** — routers and hover handlers warm the exact queries screens will read
- **Virtualized windows** — bounded relational pages follow any list virtualizer's visible range
- **Custom service queries** — read non-CRUD service methods through the same hooks
- **Full TypeScript** — define a schema once, get inference through builders, relations, and mutations

## Documentation

See the [guide and API reference](https://humaans.github.io/figbird/), try the [issue tracker demo](demo/README.md), or read [the design principles](PHILOSOPHY.md).

## Package entry points

- `figbird` — the library.
- `figbird/testing` — an in-memory client for tests.

Both ship as ESM and CommonJS. Any other import path is private.

## Releasing

1. Run [Prepare npm release](https://github.com/humaans/figbird/actions/workflows/prepare-release.yml) on `master`. Choose `stable` to remove the prerelease suffix, or `patch` / `minor` / `major` for the next stable version. For previews, use `prerelease` to increment or `prepatch` / `preminor` / `premajor` to start a series.
2. Check the PR's package versions and changelog. **Approve workflows to run** if prompted, then merge when checks pass.
3. Wait for **Stage npm release**, then review and approve the tarball in npm's [Staged Packages tab](https://www.npmjs.com/) with 2FA. This publishes it. Finish before preparing another release.
4. Verify: `npm view figbird@latest version` (use `figbird@next` for prereleases).

| Release | npm tag | Install |
| --- | --- | --- |
| Stable | `latest` | `npm install figbird` |
| Prerelease | `next` | `npm install figbird@next` |

The browser devtools extension is versioned separately, in `extensions/version.json`.
