# Figbird Philosophy

`DESIGN.md` says how Figbird works. This document says why it is shaped this way, so that the
next person who wonders "shouldn't this be a sync engine?" or "couldn't the cache answer this
too?" can see that we have been here before, and what we found.

## What Figbird is

Figbird is a request cache with a normalized entity store, relational assembly and realtime
updates. The server answers queries. The client remembers the answers, joins them into trees,
keeps them fresh with events, and asks again whenever it can't be sure.

The idea people start from is "a local database plus projections". Figbird is not that, and the
difference is the whole design.

## Why it is not a local database

A local database with projections is simple when the local copy is complete, or when something
authoritative says exactly which part of it is complete. Figbird has neither:

- **It holds slices.** A window of people, the job roles for those people, one person's time
  away. It never holds "all of people". Answering a new query from slices means proving the
  slices cover it, and that proof is where almost every hard bug has lived.
- **The server decides things the client can't see.** Permissions, default filters, virtual
  fields, temporal views and custom operators all live in server hooks. A filter the client
  sends is not always the filter the server applied.
- **Events are hints.** They carry no sequence the client can order against a response, they are
  lost while disconnected, and some writes never emit one.
- **Rows carry only `updatedAt`.** That orders two versions of one row well enough. It does not
  say whether a list response already includes a given change.

A sync engine (Zero, Replicache, ElectricSQL) removes these problems by moving them to the
server: a versioned change log, the server tracking what each client holds, permissions
expressed as data the engine can read. That is a different backend, not a different client.
With permissions and derived fields in Feathers hooks, the server query is the natural unit of
truth for us, and Figbird is built around it.

## The principles

1. **A refetch is always correct.** Every query can be answered by asking the server. Everything
   else Figbird does is an optimization on top of that, and must never be the only way to reach
   a correct state.

2. **Membership comes from the server.** A query's rows are the ones a server response
   returned, maintained by events. The entity store shares row *values* between queries. The
   only shared *membership* is a filter the server answered completely (an `.all()`), which is
   recorded by filter, not by query, so no query can vouch for another.

3. **Events are hints, not a log.** An event may patch a row everywhere it is shown. It may
   update a list when the effect is provable from what the list already holds. Otherwise it
   marks the list stale and the list refetches.

4. **Local answers need a short proof.** The cache may answer a read without a request only when
   the reason fits in a sentence:
   - a `get(id)` of a row that is cached;
   - a relation leaf whose ids are all cached;
   - a find on rows that a loaded `.all()` holds completely.

   If the proof needs bookkeeping about other queries' states, timing, or in-flight requests, the
   read should go to the server instead.

5. **Windows are the default shape, so they must hold.** Screens load a window and its
   relations, then load more as the user opens things. What is already cached is reused, not
   reloaded. A window is correct because the server returned it. Local window updates are
   limited to effects provable from the rows on screen: a visible row changed, a row sorts
   strictly inside the loaded run, the last page is underfilled. Anything else refetches the
   window.

6. **Prefer the asymmetric trade.** When a mechanism saves a request but its correctness depends
   on every interleaving of events, responses, reconnects and mutations, a refetch is the better
   design. A few extra requests are cheap and visible. A wrong row that never corrects is
   neither.

7. **Wrong data must heal.** Approximations are fine when the next fetch corrects them, so no
   path may leave a query permanently trusted and stale. This is the property the fuzz tests
   check.

## How the store is layered

Three layers, each derived from the one before:

1. **Rows.** Confirmed server rows and pending optimistic changes are kept apart. The rows
   queries see are the confirmed rows with pending changes applied on top. An optimistic write
   never modifies a confirmed row, so rejecting one just drops it. Each confirmed row also
   records when the server last confirmed it, so a copy cached before a reconnect, or one a
   later request has since refreshed, is never taken for the server's current word.
2. **Coverage.** Which filters are completely loaded, and as of when. Only a server response
   for that filter, or a broader trusted filter, can mark one complete. A filter the server
   contradicts (it returns a row the filter rejects) covers nothing: that list keeps the
   server's rows and asks again when they may have changed.
3. **Queries.** A query shows its own server page, kept current by events. An `.all()` list
   whose coverage is trusted is a view of that coverage record, as is any narrower read the
   record covers. While it owes a refetch it keeps its last rows current on its own until
   the response replaces both. The fuzz tests check at every step that a settled list and
   its coverage record hold the same rows.

Each layer records its own facts when they happen. A cause for doubt (a reconnect, a failed
fetch, an event that can't be placed) is counted once, where it is learned. Scheduling a
refetch for later never counts it again, which is what lets two lists with one filter share
one request.

`queryStore.ts` is where these meet the fetch runner, the event queue, mutation lanes and the
reconcile scheduler. Most of its difficulty is the order of steps when a response or an event
batch lands. That order is inherent to the promises below, and the fuzz tests are what check it.

## What we learned the hard way

Local reads from filtered lists (0.25.4) took several rounds of review to get right. Each round
added a rule for one interleaving, and the next review found another: a list that was mid-refetch,
owed a refetch, read from its own twin, or answered by an older response. The lesson is
principle 4: once a local answer depends on the state of other queries, the cost is not the
code, it is the number of orderings that code must survive. Recording coverage by filter
(layer 2) is what removed the twin and chain cases for good.

## What we tried to remove, and why it stayed

In December 2026 we went looking for mechanisms to delete in favour of a plain refetch. Most
turned out to be earning their place:

- **Replaying events over a response.** It does not save a request: Figbird refetches after a
  race either way. It keeps the list right in between. Without it a row you just created
  vanishes for one round trip, or a list never finishes loading while events keep arriving.
- **Reads waiting on a list that is refetching.** Without it, a page of thirty cards sends
  thirty-one requests on a reconnect that missed events, where one is enough.
- **Re-asking the holders of a row a list refetch dropped.** It only matters when a write emits
  no event, but without it the stale row never heals, which breaks principle 7.
- **A list vouching for its own twin.** Removed, by recording coverage per filter: two lists
  with the same filter share one record, so neither can confirm the other. A narrower list
  filled from a broader one still answers reads narrower than itself.

The library's size follows from what it promises: normalized rows, live updates, lists that
answer narrower reads, optimistic writes, windows and relations. The bugs have come from pairs
of those meeting, so the way to fewer bugs is fewer promises or clearer layers, not less code.

## When a sync engine would be the right move

This design is a response to our constraints, not a rejection of sync engines. These are the
pieces that would change the answer, cheapest first, and what each would let Figbird delete:

- **A per-recipient event sequence with replay.** The client already learns at login whether it
  missed events. Replay would let it fetch the gap instead of refetching active queries. This is
  the one piece that could delete client code (the sync stamps, the waiting reads, the re-asking
  of holders), but only if the guarantee is absolute. If any write can skip the stream, the
  fallback stays and both paths must be maintained.
- **Transaction ids on events and snapshots on responses.** The client could know exactly whether
  a response includes a change, in place of comparing `updatedAt`. The replay over responses
  stays. Worth it only if that approximation causes visible errors, because every write path must carry the
  id and the client still needs a fallback for events without one.
- **Server-declared coverage.** The server states the exact filter it applied, or that it can't
  vouch. Needed only if lists are to answer other queries beyond the short proofs in principle
  4. It requires the server to know that no hook, permission rule or custom query shaped the
  result, which is the fragile part.
- **A real replica.** Row-level change feed, permissions as data, queries registered with the
  server. At that point Figbird's read model would be the wrong tool and an existing engine the
  right one.

Each step buys exactness with server commitment. Take one when a measured problem justifies it,
not because the simpler rule feels approximate.
