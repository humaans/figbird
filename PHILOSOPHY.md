# Figbird Philosophy

`DESIGN.md` says how Figbird works. This document says why it is shaped this way, so that the
next person who wonders "shouldn't this be a sync engine?" or "couldn't the cache answer this
too?" can see that we have been here before, and what we found.

## What Figbird is

Figbird is a request cache with a normalized entity store, relational assembly and realtime
updates. The server answers queries. The client remembers the answers, joins them into trees,
keeps them fresh with events, and asks again whenever it can't be sure.

For example, opening issue 42 can update its title in every live list showing it. It tells
us nothing about whether issue 42 belongs in a different list. If a local edit changes the
issue's assignee, a list filtered by assignee can act on that change. Other issues in the
cache have given it no new reason to change.

## Why it is not a local database

To answer a new list query locally, Figbird would need to know exactly which part of
the server's data it holds. Several things make that hard.

- **It holds slices.** A window of people, the job roles for those people, one person's time
  away. Even a complete `.all()` list is complete only for that request. A different filter
  or page asks the server for its own membership.
- **The server decides things the client can't see.** Permissions, default filters, virtual
  fields, temporal views and custom operators all live in server hooks. A filter the client
  sends is not always the filter the server applied.
- **Events are hints.** They carry no sequence the client can order against a response, they are
  lost while disconnected, and some writes never emit one.
- **A timestamp can order versions of one row.** Figbird assumes that a later write to the same
  record never has an earlier `updatedAt`. If two patches disagree at the same time, Figbird asks
  the server. The timestamp alone cannot say whether a list already includes a change.

A sync engine (Zero, Replicache, ElectricSQL) removes these problems by moving them to the
server: a versioned change log, the server tracking what each client holds, permissions
expressed as data the engine can read. That is a different backend, not a different client.
With permissions and derived fields in Feathers hooks, the server query is the natural unit of
truth for us, and Figbird is built around it.

## The principles

1. **The server can answer every query.** Local updates must leave a path back to the server's
   answer. That assumes the server returns current rows with consistent identities and ordering.

2. **Membership comes from the server.** A query's rows are the ones its own server response
   returned, maintained by events. The entity store shares row *values* between queries. It
   never shares *membership*: a response updates the rows other queries already show, but it
   adds no row to another query's list, and no list answers for another query. A verified
   deletion affects every live query that might have counted the row, even off screen.

3. **Events are hints, not a log.** An event may patch a row everywhere it is shown. It may
   update a list when the effect is provable from what the list already holds. Otherwise it
   marks the list stale and the list refetches.

4. **Local answers need a short proof.** The cache may start a read without a request only when
   the reason fits in a sentence:
   - a plain `get(id)` of a full row some live query already loaded,
   - an exhaustive find pinned to ids, such as a `one` relation, whose ids are all cached,
   - a `get(id)` of a row the client has just created and the server has not confirmed yet.

   Each of these names its rows by id, so there is no membership to prove. The cached row is as
   fresh as the query that fetched it, and `staleTime` decides whether to revalidate, as for any
   warm query. A read that asks *which* rows match goes to the server, even when a loaded list
   happens to hold all of them.

5. **Windows are the default shape, so they must hold.** Screens load a window and its
   relations, then load more as the user opens things. A window is correct because the server
   returned it. Local updates are limited to what the page itself proves:
   - A first page that is not full holds the whole set, so it is kept like an `.all()` list.
   - On any page, a patch to a shown row that still matches and sorts in the same place updates
     in place.
   - On a full first page, a row new to the set that sorts inside the page is placed and the
     last row dropped. When a row sorts past the page and the total includes unseen rows,
     the page checks with the server before counting it. A delayed event may describe a
     change the last response already counted.

   Anything else refetches the page: a shown row removed, filtered out or re-sorted on a full
   page, a matching row removed that is not shown, any other change on a later page, a tie with
   the last row, a row whose earlier membership is unknown.

   While it refetches, the page keeps the rows it had and then swaps to the new page whole,
   so a change made elsewhere never shows as a page one row short. The exception is the
   user's own optimistic removal: that row is hidden at once, because a row that lingers
   after "delete" reads as a failure.

6. **Prefer the asymmetric trade.** When a mechanism saves a request but its correctness depends
   on every interleaving of events, responses, reconnects and mutations, a refetch is the better
   design. A few extra requests are cheap and visible. A wrong row that never corrects is
   neither.

7. **Wrong data must heal.** Approximations are fine when the next fetch corrects them, so no
   path may leave a query permanently trusted and stale. This is the property the fuzz tests
   check.

## How the store is layered

The server supplies two kinds of information.

1. **Rows.** Confirmed server rows and pending optimistic changes are kept apart. The rows
   queries see are the confirmed rows with pending changes applied on top. An optimistic write
   never modifies a confirmed row, so rejecting one just drops it. Each confirmed row also
   records when the server last confirmed it, so a copy cached before a reconnect, or one a
   later request has since refreshed, is never taken for the server's current word.
2. **Queries.** A query shows its own server answer, kept current by events. An `.all()` list
   holds the complete set for its filter, so events add, remove and re-sort its rows whenever
   the client can evaluate the filter and sort. A list the server contradicts (it returns a row
   the filter rejects) becomes server-decided: it keeps the server's rows and asks again when
   they may have changed. A page follows principle 5. A fetch can update an existing row in
   another live query. Discovering a row in a response provides no evidence that it just
   joined another list. Snapshots and server-computed answers keep their own values.

Mutation lanes order writes for each id. The replica applies those pending writes to its
latest confirmed row after each change. There is only one confirmed copy to roll back to.

Beside them a small sync ledger records one fact per query: whether its own last server answer
is newer than the last reconnect, the last `figbird.refetch(service)` and the last reason it
was given to check again. A cause for doubt (a reconnect, a failed fetch, an event that can't
be placed) is counted once, when it is learned. Scheduling a refetch for later never counts it
again.

`queryStore.ts` is where these meet the fetch runner, the event queue, mutation lanes and the
reconcile scheduler. Most of its difficulty is the order of steps when a response or an event
batch lands. That order is inherent to the promises below, and the fuzz tests are what check it.

## What we learned the hard way

Local reads from filtered lists (0.25.4) took several rounds of review to get right. Each round
added a rule for one interleaving, and the next review found another: a list that was mid-refetch,
owed a refetch, read from its own twin, or answered by an older response. Recording coverage by
filter in place of by query removed the twin and chain cases, and the reviews kept finding more.

In December 2026 we removed list coverage entirely. A list no longer answers any other query,
and a find that is a subset of a loaded list (a narrower filter, a page of it) costs a request.
The lesson is principle 4: once a local answer depends on the state of other queries, the cost
is not the code, it is the number of orderings that code must survive.

## What we tried to remove, and what stayed

In December 2026 we went looking for mechanisms to delete in favour of a plain refetch. The
first pass kept most of them. The second removed everything that existed to let one list answer
for another query.

Stayed:

- **Replaying events over a response.** It does not save a request: Figbird refetches after a
  race either way. It keeps the list right in between. Without it a row you just created
  vanishes for one round trip, or a list never finishes loading while events keep arriving.

Removed:

- **Lists answering other reads.** An unfiltered `.all()` no longer stands in for the service,
  and a filtered one no longer answers narrower finds. The cost is one request for each such
  read. An `.all()` nobody subscribes to is no longer refetched in the background either.
- **Reads waiting on the list that covers them.** After a reconnect or
  `figbird.refetch(service)`, finds go first. A live get waits only for a pending find that
  already holds its row. If the find returns that row, the get is fresh. If the find fails
  or drops it, the get asks for itself. Narrower finds each refetch themselves.
- **Re-asking the holders of a row a filtered list dropped.** Each query relies on its own
  refetch. The cost: when a write emits no event, another query still showing the row stays
  stale. It heals on that query's own next fetch (a remount past `staleTime`, a reconnect, a
  `refetch`), not at once.
- **Sharing membership between similar lists.** A list can establish the freshness of a
  full row for a later `get(id)`. Another list still determines its own membership.

The library's size follows from what it promises: normalized rows, live updates, optimistic
writes, windows and relations. The bugs have come from pairs of those meeting, so the way to
fewer bugs is fewer promises or clearer layers, not less code. Lists that answer narrower reads
was the promise we withdrew.

## When a sync engine would be the right move

This design is a response to our constraints, not a rejection of sync engines. These are the
pieces that would change the answer, cheapest first, and what each would let Figbird delete:

- **A per-recipient event sequence with replay.** The client already learns at login whether it
  missed events. Replay would let it fetch the gap instead of refetching active queries. This is
  the one piece that could delete client code (the sync ledger and the reconnect refetch of
  every active query), but only if the guarantee is absolute. If any write can skip the stream, the
  fallback stays and both paths must be maintained.
- **Transaction ids on events and snapshots on responses.** The client could know exactly whether
  a response includes a change, in place of comparing `updatedAt`. The replay over responses
  stays. Worth it only if that approximation causes visible errors, because every write path must carry the
  id and the client still needs a fallback for events without one.
- **Server-declared coverage.** The server states the exact filter it applied, or that it can't
  vouch. Needed only if lists are to answer other queries again, which they stopped doing in
  December 2026. It requires the server to know that no hook, permission rule or custom query
  shaped the result, which is the fragile part.
- **A real replica.** Row-level change feed, permissions as data, queries registered with the
  server. At that point Figbird's read model would be the wrong tool and an existing engine the
  right one.

Each step buys exactness with server commitment. Take one when a measured problem justifies it,
not because the simpler rule feels approximate.
