# Figbird

A realtime, relational data layer for React + Feathers applications. Used in production at [Humaans](https://humaans.io/).

Figbird gives you one query hook that fetches an entity graph — a record together with its relations — and keeps it updated. When a record changes, from this component, another component, or a realtime event from the server, every query referencing that data re-renders with the new state. No cache invalidation, no manual refetching.

## Install

```sh
pnpm add figbird
```

## Usage

```tsx
import {
  Figbird,
  FigbirdProvider,
  FeathersAdapter,
  createSchema,
  service,
  createHooks,
} from 'figbird'

const schema = createSchema({
  services: {
    notes: service<{ item: Note }>(),
    users: service<{ item: User }>(),
  },
  relationships: {
    notes: ({ one }) => ({
      author: one({ sourceField: 'authorId', destService: 'users' }),
    }),
  },
})

const figbird = new Figbird({
  adapter: new FeathersAdapter(feathersClient),
  schema,
})

export const { useQuery, useMutations, useAction, q } = createHooks(schema)

function Notes() {
  const notes = useQuery(q.notes.where({ read: false }).related('author'))

  return notes.map(note => <NoteRow key={note.id} note={note} />)
}

function NoteRow({ note }: { note: Note & { author?: User } }) {
  const m = useMutations()
  const markRead = useAction('mark read', () => m.notes.patch(note.id, { read: true }))

  return (
    <button onClick={markRead.run} disabled={markRead.pending}>
      {note.content} — {note.author?.name}
    </button>
  )
}

function Root() {
  return (
    <FigbirdProvider figbird={figbird}>
      <Notes />
    </FigbirdProvider>
  )
}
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
