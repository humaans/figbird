# Figbird Changelog

## 0.28.0

- **Breaking** — A query now changes only through its own reads, realtime events, your writes, and the checks after a reconnect or a hidden tab. Another query's read no longer updates, removes or refreshes its rows. If a service changes data without sending an event, call `figbird.refetch(service)`.
- **Breaking** — `staleTime` now applies when a component opens a query nothing else is using. A query already on screen, prepared or prefetched is shared without another request, even with `staleTime: 0`. Call `refetch()` to read it again.
- **Breaking** — `figbird.refetch(service)` and a reconnect now read every live `.get(id)`, even when a list shows the same row. Turn on `batchGets` to send them as one request.
- **Breaking** — Custom adapters no longer need `findByIds`. Remove it.
- **Breaking** — Edits queued behind a successful remove are always cancelled, even if the ID was created again meanwhile.
- A row that leaves a full page disappears at once instead of staying until the refetch lands.
- Lists no longer stay wrong when changes, refetches and your own edits overlap in an unlucky order.
- A late event can no longer bring back a deleted row.
- A rejected edit no longer refetches the lists it touched.
- Large bursts of events use less CPU.

## 0.27.0

- Gets with request parameters now fetch their own result and refetch on changes to that ID. You can remove `.server()` from these reads.
- Declare local predicates and server-only find parameters once per service with `.operators()`, or use `service().server()` for all its reads.
- **Breaking** — Move adapter `byService` entries to `service().operators()`. Global operator functions stay on the adapter.
- Custom predicates wait for a complete row during optimistic writes. Pass `optimisticItem` to supply one immediately.
- Writes with a nonempty `params.query` now refresh affected reads so partial replies cannot replace complete rows.
- Existing views keep successful optimistic edits when verification returns stale data or a later write fails.
- Batch creates apply complete results even when other rows need a refresh.
- Projected lists and windows hide confirmed deletions even when a refresh fails.
- Reading a related record now refreshes filters that depend on its server-computed fields.
- Server-only reads and `$select` keep their last server answer during optimistic edits.
- Live `network-only` lists now respond to realtime events.
- TypeScript now preserves the query kind after `.snapshot()`, including single-record reads and pagination controls.

## 0.26.1

- Filtered counts and page totals now refresh when a removal event omits filter fields.

## 0.26.0

### Upgrading

- `.all()` no longer preloads other filters or pages. Use `figbird.prepare(query)` for the exact list you need.
- `.get(id)` can still show a row from `.all()` immediately and now respects `staleTime`.
- On reconnect, active lists refresh independently. Idle `.all()` lists wait until you reopen them.

### Adapters and inspection

- `FeathersAdapter` can batch plain `.get(id)` calls. Enable `batchGets` only where `find` and `get`
  return the same data to the same users.
- Custom adapters now receive the last confirmed row as a second argument to `isInvalidationEvent`.
- `figbird.inspectCache()` no longer returns the `materialized` field on each service.
- `figbird.inspect()` can report `server-decided` when a server result disagrees with the local filter.

### Lists and realtime updates

- Overlapping reads and realtime updates now keep page order and totals in sync.
- Full pages keep all rows visible while Figbird replaces a record someone else removed.
- If older data still conflicts after a retry, Figbird keeps the last good page and reports a refresh error.
- Lists filtered by related records stay in sync after refreshes, rollbacks and ID-only events.
- Lists with server-defined filters keep refreshing after an empty result.
- Conflicting updates with the same timestamp trigger a refresh, including late write responses.
- `$select` results keep their server formatting during realtime updates.
- Realtime updates trigger fewer duplicate page requests.
- `.get(id)` refreshes no longer wait for unrelated lists.

### Mutations and retries

- Rolling back an optimistic edit restores the row's position and preserves newer changes.
- Late write responses no longer undo deletions or remove recreated records.
- Resetting an error boundary retries failed queries even while another query is loading.
- `useWindowQuery` retries failed pages when you return after an interrupted render.

## 0.25.4

- A filtered `.all()` list now answers, with no request, `.get(id)` of any record it holds and
  finds that narrow its filter: that add conditions, or keep some of its `$in` values, such as
  relations that filter by the same condition. Before, only an unfiltered `.all()` did. Like
  the list itself, these reads are kept current by realtime events rather than `staleTime` or
  a query's own `refetch()`, so they need a service that sends events; use `.server()` to
  always ask the server. A list stops answering other reads from the moment it may have missed
  changes (a reconnect, `figbird.refetch(service)`, or a reconcile) until its refetch lands;
  reads it will answer, including ones mounted meanwhile, wait for that refetch rather than
  asking the server too.
  A list's filter must be everything the server applies: if the server fills in a condition
  the query leaves out, send it explicitly, or use `.server()`.
- After a reconnect or `figbird.refetch(service)`, records no query holds leave the cache, and so
  does a record a list's refetch drops when nothing else holds it. A window or a rolled-back
  optimistic mutation no longer brings back such a record's outdated copy.
- An `.all()` find with no `.orderBy()` is now answered from a loaded list too. It keeps the
  order it shows, with new rows in the list's order. Before, only sorted finds were.

## 0.25.3

- Cursor-paginated lists (`.paginate()` and `useWindowQuery`) update sooner after a change:
  they no longer wait for requests that were already in flight.
- Fixed a realtime update being lost from a cursor-paginated list when it arrived while
  `loadMore()` was in flight.

## 0.25.2

- Queries the cache can already answer now render at once, with no loading state: `.get(id)`
  of a record a list has loaded, and `one` relations to loaded records. Within `staleTime`
  they make no request; use `.server()` to always ask the server.

## 0.25.1

- `retry: Infinity` now keeps retrying for as long as the query is in use. Before, most
  queries treated it as no retries.
- `useWindowQuery` on cursor-paginated services now shows realtime changes to rows past the
  first page. It refetches the loaded pages on each realtime event to do so.
- If that refetch fails, `useWindowQuery` now reports the `error` wherever you have scrolled
  to, not only on the first page.
- Fixed more cases of out-of-date rows in cursor `.paginate()` and `useWindowQuery`.
- DevTools now shows fetch history and errors for custom service queries.

## 0.25.0

### New features

- **Custom service queries:** declare non-CRUD read methods with
  `service<T>().queries({ name: query<F>() })` and read them via `q.<service>.<method>(...)`
  using the existing hooks, `prepare()`/`prefetch()`, and DevTools. Adapters can implement
  `call()` (falling back to `mutate()`).
- **`.server()` on `.get(id)`:** refetch on realtime updates when a single-record endpoint
  uses server-only params or computed fields.
- **Custom connection hooks (`connectionEvents`):** customize or wrap `FeathersAdapter`
  connection detection (for example, wait for an authenticated socket event before refetching
  on reconnect).
- **Direct Feathers client typing:** pass typed `@feathersjs/feathers` clients (including
  partial-CRUD services) directly to `new FeathersAdapter(app)` without casts, and pass an
  optional 3rd generic to `createHooks` so `useFeathers()` returns your extended client type.
- **DevTools opt-out:** pass `devtools: false` to `new Figbird(...)` to disable browser
  DevTools registration.

### Type changes

- Services without declared custom `methods` now type `ServiceMethods` as
  `Record<never, never>` instead of `Record<string, never>`, tightening property checks on `m`.
- Services without explicit `create`/`update`/`patch` payload types now default to
  `Partial<Item>`, `Item`, and `Partial<Item>` instead of `unknown`, so writes with fields
  outside the item type no longer compile (declare payload types on the service to allow them).
- Custom queries widen `FigbirdEvent` (`'read:start' | 'read:end' | 'read:error'`),
  `InspectedQuery` (`method: string`, `classification` adds `'custom'`), `ExplainNode['kind']`
  (adds `'custom'`), and `AnyQueryInput<S>` (now includes `CustomQuery`).

### Fixes & improvements

- **Suspense & ErrorBoundary recovery:** large Suspense trees commit cleanly, resetting an
  ErrorBoundary recovers held/prepared queries and all failed siblings together, warm reads
  respect `staleTime` without extra refetches, and unawaited `figbird.prepare()` handles no
  longer trigger unhandled promise rejections.
- **Pagination & window queries:** fixed stale pages, lost realtime updates, duplicate `.all()`
  rows, and unnecessary refetches in cursor `.paginate()` and `useWindowQuery`; fixed offset
  windows and `.skip()` finds missing shifted rows or dropping empty-window `refetch()` state;
  and kept server-capped finds bounded across realtime updates.
- **Realtime & queries:** fixed realtime updates for nested, self-referential, and junction
  relational filters, and ignored `undefined` filter/`$sort` values and empty `$or`/`$and`
  clauses instead of breaking local matching.
- **Mutations & cleanup:** a failed optimistic write no longer overwrites a realtime update
  that landed just before it, optimistic `remove()` no longer double-applies on server ack,
  `figbird.transaction()` no longer waits on debounced `MutationQueue` patches for the same
  record, and throwing listeners no longer break `dispose()`.
- **TypeScript & packaging:** match scalar values against array fields in `.where()`, support
  multi-row `patch(null, ...)` / `remove(null, ...)` on `useFeathers()`, preserve related
  types on items with index signatures, export missing public return types, and ship CJS
  declarations under `exports.require.types`.

## 0.24.2

- An older realtime `created` event no longer overwrites a newer copy of the same row.

## 0.24.1

- New `continuity` option. If your app can tell when realtime events were missed, for
  example from a sequence number the server sends, Figbird can skip the refetch it does
  after every reconnect, and refetch when you report a gap. Without it, every reconnect
  refetches, as before.
- **Breaking:** adapters can no longer skip the reconnect refetch with `reconcile: false`,
  added in 0.24.0. Use the `continuity` option instead.
- A realtime query whose refetch fails is now retried on the next reconnect, instead of
  staying stale.

## 0.24.0

The relational rewrite.

Each screen can now ask for the records and relations it needs in a single typed
query. Figbird joins data across services and keeps the result live, merging
realtime events locally when it can safely determine the result and refetching
when it needs the server.

- Suspense-native `useQuery` and the `q` builder for relational reads, `useQueries`
  for parallel reads, and `useQueryResult` / `useQueryResults` for result objects
  with query status and controls.
- Offset and native cursor pagination, plus `useWindowQuery` for virtualized lists.
- Reusable `defineQuery` factories with validated arguments, and `figbird.prepare`
  for route prefetching.
- Optimistic-by-default writes through `m`, with `useAction` and `useMutating` for
  tracking activity. Writes to the same record run in order and rebase optimistic
  changes over server responses and failures. Use `optimisticPatch` when the local
  projection differs from the server payload.
- Explicit mutation queues for ordered writes across records and services, with
  scheduling, patch coalescing, retries, flush, and discard.
- Atomic multi-service transactions through `figbird.transaction()` when supported
  by the adapter. `feathersTransactions()` connects to an application-provided
  transaction service.
- Queries stay fresh for five minutes by default, configurable with `staleTime`.
  Prepared queries can hand data to the destination without another fetch.
  Stale queries refresh on tab visibility recovery; `reconnectJitter` staggers
  reconnect refetches.
- Transient query failures retry up to three times with exponential backoff.
  Configure or disable this with `retry` and `retryDelay`.
- Allow adapters to skip reconnect reconciliation with `reconcile: false` when they
  can prove no realtime events were missed, while preserving reconnect diagnostics
  and pending reconciliation.
- Safer realtime updates across both new and legacy APIs: fetch responses preserve
  newer events and optimistic writes, and disabled realtime queries stay fixed
  snapshots. Removed records produce `ItemRemovedError`, detectable with
  `isItemRemovedError()`.
- Chrome and Firefox DevTools for inspecting queries, cache data, realtime events,
  and writes, plus `figbird.events` for application-level diagnostics.
- A `figbird/testing` in-memory client for tests.

Breaking changes from 0.23:

- Replace `defineSchema` service-definition maps with `createSchema`, `service`,
  and typed relationship helpers. Use the `ServiceItem<S, N>` family instead of
  the old `Item` / `Create` / `Update` / `Patch` / `Query` / `Methods` extractors.
- Replace `createHooks(figbird)` with `createHooks(schema)`. Hooks resolve the
  runtime instance from `FigbirdProvider`; imperative code uses instance methods.
- Services separate schema names from transport paths, configured with
  `service<T>().at(path)`. Builders, relationships, `m`, and `useMutating` take
  schema names; descriptor APIs, `useFeathers`, and deprecated hooks take paths.
- Rename `figbird.query(desc)` to `figbird.queryDesc(desc)` and
  `figbird.mutate(desc)` to `figbird.mutateDesc(desc)`. `figbird.query()` now accepts
  query builders and bound requests.
- Rename constructor option `eventBatchProcessingInterval` to `eventBatchInterval`.
- Replace `useService` and `useMethod` with `m.<service>` handles.
- Internal deep imports are no longer exported. Use `figbird` or `figbird/testing`;
  `figbird/package.json` and `figbird/tsconfig.json` remain available.

Deprecated: `useFind` / `useGet` in favor of `useQuery` and builders, and
`useMutation` in favor of `m`, `useAction`, and `useMutating`. These hooks remain
available for gradual migration.

See the [docs](https://humaans.github.io/figbird) for usage and migration details.

## 0.23.0

- Breaking: replace `defineSchema`/`defineService` service-object schemas with a canonical service-definition map passed to `defineSchema<ServiceMap>()`.
- Breaking: remove `defineSchemaFor`; generated and handwritten schemas now use the same `defineSchema` API.
- Add optional `defineSchema<ServiceMap>({ services: { key: { path } } })` config for mapping typed service keys to transport service paths.

## 0.22.1

- Rebuild package artifacts during `npm pack`/`npm publish` so `npm run release` publishes fresh `dist` entrypoints.
- Limit the published npm package to the library source, built artifacts, and public project metadata.

## 0.22.0

- Add `useService` and `useMethod` hooks, including typed versions from `createHooks`.
- Add `defineSchemaFor` for schemas backed by generated service contract maps.
- Rename schema helpers from `createSchema`/`service` to `defineSchema`/`defineService`.
- Export `isPending`, `isFetching`, `isLoading`, and `isIdle` query state helpers.
- Align direct `Figbird.query()` calls with hook defaults for realtime merge and stale-while-revalidate fetching.
- Prevent stale fetch responses from overwriting newer realtime or mutation cache updates.
- Keep query-to-item cache indexes in sync after refetches so later realtime events only update current query results.
- Isolate cache identity for queries with custom `matcher` functions to avoid sharing results across incompatible matchers.

## 0.21.3

- Upgrade all deps
- Upgrade to TypeScript 6

## 0.21.2

- Replace ESLint with oxlint for faster linting.
- Fix minimatch security vulnerability via npm override.

## 0.21.1

- Remove the `idle` status from `useFind` and `useGet` result to keep consumer code simpler. For cases where `idle` was previously useful look for combination of status `loading` and `isFetching` false.
- Fix `data` type narrowing so that `null` is excluded when `status` is `success`.

## 0.21.0

Full TypeScript support with schema-driven type inference:

- **Schema DSL** - Define services with `createSchema` and `service<T>()` for full type inference across all hooks and methods
- **Typed hooks** - `createHooks(figbird)` returns `useFind`, `useGet`, `useMutation`, and `useFeathers` with types narrowed by service name
- **Typed Feathers client** - `useFeathers()` returns a `TypedFeathersClient` with fully typed CRUD methods based on your schema
- **Custom methods** - Define typed custom service methods in your schema (e.g., `methods: { archive: (ids: string[]) => Promise<{ count: number }> }`)
- **Typed mutation payloads** - `useMutation` methods (`create`, `update`, `patch`) accept typed payloads derived from schema definitions

## 0.20.0

- A full rewrite of the internals to simplify the code and especially React bindings. Figbird now has a core implementation in pure JavaScript that is independent from React and allows creating queries and interacting with them directly via the figbird class methods. The React hooks API remains largely unchanged. With this the feathers specific bindings are also extracted into a dedicated feathers adapter module. This allows adapting figbird to other frameworks and libraries.
- Continue listening to realtime events and incorporating them into cache even if the query is not currently mounted.
- Ingest realtime events in 100ms batches to reduce the number of re-renders.
- Make sure we refetch queries marked with `realtime 'refetch'` if they got stale during a previous fetch.

## 0.19.0

- Fix - remove a dependency on `result.total` when merging realtime events in
- Upgrade all dependencies to address security alerts.

## 0.18.0

- Introduce support for endpoints that do not respond with `result.total` or `result.total` as -1 when using `allPages: true` to indicate that the endpoint is not counting the total available results, instead figbird will keep paging over the API until all data is gathered
- Introduce a new option `parallelLimit` to `useFind` to limit max number of requests, default value is 4
- Introduce a new option on `Provider` for `defaultPageSize` and `defaultPageSizeWhenFetchingAll`
- Upgrade all dependencies to address security alerts.

## 0.17.0

- Upgrade all dependencies to address security alerts.

## 0.15.0

- Upgrade all dependencies to address security alerts.

## 0.14.0

- Rewrite internals for useQuery to address several issues and simplify the code
- Reduce the internal states in useQuery to reduce number of re-renders
- Fix an issue where cache-first would refetch when params changed

## 0.13.1

- Fix an issue where multi operations in useMutation (e.g. creating an array of items) would not correctly update the cache after completing

## 0.13.0

- Switch the cache store from `tiny-atom` to `kinfolk`. Breaking change if you're relying on using the cache directly. Refer to [`kinfolk`](https://github.com/KidkArolis/kinfolk/ documentation] for how to consume the new cache.
- Remove the deprecated `loading: boolean` and `reloading: boolean` from `useFind` and `useGet` result - use `status: string` and `isFetching: boolean` instead.
- Upgrade all dependencies.

## 0.12.2

- Upgrade all dependencies to address security alerts.

## 0.12.1

- Upgrade all dependencies to address security alerts.

## 0.12.0

- Upgrade all dependencies.
- Replace babel with swc.

## 0.11.1

- Fix an issue with `parallel: true` where it wasn't always fetching the last page of data.

## 0.11.0

- Add `parallel: true` option to useFind to use in combination with `allPages: true` that fetches all pages (after the 1st one) in parallel, resulting in faster page loads for when multiple pages need to be fetched.

## 0.10.1

- Fix: when skip is set to `true`, return data as `null` even if there's cached data available.

## 0.10.0

- Add support for multi remove, in addition to multi create.

## 0.9.0

- Add support for multi operations. E.g. multi create result, which is an array, now gets correctly incorporated into the cache.

## 0.8.1

- Do not dispatch mutation `success` / `error` if the component is unmounted
- Upgrade all dependencies

## 0.8.0

- The return values of `useGet`, `useFind` and `useMutation` are now wrapped in `useMemo`. This means they don't change between renders unless some of the keys changed.
- Functions `create`, `update`, `patch`, `remove` are now wrapped in `useCallback`. This means they don't change between renders.

## 0.7.1

- Fix bad `packafge.json#main` field.

## 0.7.0

No breaking changes! But some things have been deprecated and new options have been added.

- Add `fetchPolicy` option to `useGet` and `useFind`:
  - `swr` - show cached data if possible and refetch in the background
  - `cache-first` - show cached data if possible without refetching
  - `network-only` - always refetch the data on mount
- Add `realtime` option to `useGet` and `useFind`:
  - `merge` - merge realtime events into cached queries as they come
  - `refetch` - refetch the query when realtime event is received
  - `disabled` - do not update cached data on realtime events
- Add `status` and `isFetching` that supersedes `loading` and `reloading` boolean flags, which are still there but are now deprecated. For `useGet/useFind` status can be one of `loading | success | error` and for `useMutation` it's `idle | loading | success | error`
- Add `data` in `useMutation` return value, which holds the result of last successful mutation
- Log a warning if an item doesn't have an ID to help identify a misconfigured `idField`
- Add `matcher` option to `useGet` and `useFind` for customising how objects get matched against queries, e.g. useful if you use a custom filter or operation and want to handle that correctly client side
- Remove dependency on `@feathersjs/adapter-commons` reducing the bundle size

## 0.6.0

- Add new option `updatedAtField`, similar to `idField` it is used to extract the `updatedAt` value of an entity to know if the entity is newer or older than what's in the cache. This is to avoid overwriting older data with newer data when a get request is racing with a realtime update.
- Fix an issue with disposing the realtime event listeners. Previously, realtime event listeners were not always being disposed of, depending on the order in which components were rendered and unrendered.
- Fix an issue where updating the query in `useFind` call would put the `useFind` into incorrect state with data `null` and loading `false`. Now, in such situations, `loading` (and `reloading`) will be set to true to correctly indicate that updated query is not cached and data is being fetched.
- Fix error `useGet` and `useFind` error handling

## 0.5.1

- Fix an issue with removing realtime event listeners, chaining `.off()` doesn't work in Feathers (See https://github.com/feathersjs/feathers/issues/1704). This meant that when component with `useFind` was rendered in and out multiple times, the realtime event listeners were never being removed.

## 0.5.0

- Add `allPages` option to fetch all pages of the given resource
- Reuse in flight requests when identical (same id for get and same params hash for find)

## 0.4.0

- Add `refetch` in `useFind` and `useGet` to allow imperatively reloading the data

## 0.3.3

- Add dependencies to `useSelector`, otherwise wrong old closed over params are used. This meant that if say you change query, the old `hashedQuery` id was being used, returning wrong data in `useFind`

## 0.3.2

- Fix mutations from failing when no query object is used

## 0.3.1

- Fix `skip` option - do not fetch data when skip option is passed in to `useFind` or `useGet`

## 0.3.0

- Add `idField` option to Provider. By default look for both `id` and then `_id` - both common in Feathers applications.

## 0.2.0

- Improve realtime event listeners to work with multiple components using the same service. Previously, as soon as the component unmounts, we'd stop listening. Now, the realtime event listeners will remain active while there's at least one component connected to the given service.
- Do not add entities to cache from `created` events if they're note relevant to any queries. This avoids server events growing the cache size without any benefit to the client.

## 0.1.0

- Figbird hatched 🐣. Fully functional first version of the library.
