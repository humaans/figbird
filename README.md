# Figbird

A realtime, relational data layer for React + Feathers applications. Used in production at [Humaans](https://humaans.io/).

Figbird gives you one query hook that fetches an entity graph — a record together with its relations — and keeps it updated. When a record changes, from this component, another component, or a realtime event from the server, every query referencing that data re-renders with the new state. No cache invalidation, no manual refetching.

## Install

```sh
pnpm add figbird
```

## Usage

Describe your services and how they relate, once:

```ts
// figbird.ts
import { Figbird, FeathersAdapter, createSchema, service, createHooks } from 'figbird'

const schema = createSchema({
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
  },
})

export const figbird = new Figbird({ adapter: new FeathersAdapter(feathersClient), schema })
export const { q, useQuery, useMutations } = createHooks(schema)
```

Then each component asks for exactly the data it shows:

```tsx
function OpenIssues() {
  const m = useMutations()
  const issues = useQuery(
    q.issues.where({ status: 'open' }).related('creator').related('comments'),
  )

  return issues.map(issue => (
    <li key={issue.id}>
      {issue.title} by {issue.creator?.name} · {issue.comments.length} comments
      <button onClick={() => m.issues.patch(issue.id, { status: 'closed' })}>Close</button>
    </li>
  ))
}
```

That is the whole screen. `issues` is fully typed, relations included. Click Close and the
issue leaves the list at once, here and in every other component showing it, and comes back
if the server rejects the change. The same happens when a teammate closes it, or adds a
comment, from their own browser.

Wrap the app in a provider and a `<Suspense>` boundary:

```tsx
<FigbirdProvider figbird={figbird}>
  <Suspense fallback="Loading…">
    <OpenIssues />
  </Suspense>
</FigbirdProvider>
```

Things to know:

- **Loading:** a query's first read suspends into your `<Suspense>` boundary. After that it
  renders straight from the cache.
- **Errors:** failed fetches retry up to three times before the error reaches your
  `ErrorBoundary`.
- **Freshness:** results stay fresh for five minutes by default. Change it with `staleTime`.
- **Outside React:** use the instance directly, for example `figbird.m` for writes and
  `figbird.prepare` to load a screen's data ahead of time.

## Features

- **Relational queries** — declare relations once, `.related()` assembles live entity graphs
- **Live queries** — results update as records are created, modified, or removed
- **Suspense-native** — loading states live in boundaries, not branches
- **Optimistic mutations** — declared once per surface, rolled back on failure everywhere
- **Atomic transactions** — commit CRUD writes together through an adapter with server transaction support
- **Ordered autosave queues** — buffer and merge edits across related records without losing optimism
- **Prepare & prefetch** — routers and hover handlers warm the exact queries screens will read
- **Virtualized windows** — bounded relational pages follow any list virtualizer's visible range
- **Custom service queries** — read non-CRUD service methods through the same hooks
- **Full TypeScript** — define a schema once, get inference through builders, relations, and mutations

## Documentation

Visit [humaans.github.io/figbird](https://humaans.github.io/figbird/) for full documentation and API reference.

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
