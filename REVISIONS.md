# Experimental commit revisions

A read of page one through revision 42 includes the effects of every relevant
commit through 42. A notification for 41 can arrive late without changing that
page. A detail read at 43 says nothing about which rows belonged on page two.

## Opt in

```ts
const adapter = new FeathersAdapter(app, {
  revisions: name => name === 'issues',
})
```

Use a fresh adapter and client for each authenticated data scope. Keep this off
for services whose server cannot provide the guarantees below. Enabling it
trades more reads on recent changes for protection against late payloads.
With `batchGets`, each returned row carries the revision of the find that
supplied it. A missing row still gets an individual request. An ordinary
Feathers client keeps all the same query and mutation features without
negotiating stamps. When different updates share a timestamp, it rechecks
the row instead of guessing which one won.

## Wire format

1. The adapter sends `query.__meta.figbirdRevisions = 1` on ordinary gets,
   finds and CRUD writes. Strip it before applying the query. Legacy calls
   keep their existing response shape.
2. A successful response wraps the ordinary, authorized result. An example
   is `{"__figbird":{"revision":"42"},"result":{"total":0,"data":[]}}`.
   Use a canonical nonnegative decimal string of at most 19 digits.
3. Publish `(item, deliverySequence, "42")` for a change committed at 42.
   Include the entity id. The second argument can be omitted by passing
   `undefined`. Only the third argument is a commit revision.
   For a single-row `patched` event, an optional fourth argument `'row'`
   promises that this is the complete, authorized row as of that commit.
   Send the marker only if it is safe to use the payload as a normal
   Feathers replacement. Omit it on thin, partial or multi-write events.
4. A read that crossed a write and has no coherent snapshot can return
   `{"__figbird":{"unstable":true},"result":null}`. Figbird rejects it and
   uses the query's existing retry policy. Every page of one `.all()` walk
   must agree. On exhaustion the previous screen carries a refresh error.
5. A plain response gives no coverage. An unstamped notification always
   prompts reconciliation. Unstamped write results still reach the caller,
   and the cache requests confirmation. Custom methods and transaction
   envelopes do not negotiate stamps in this experiment.

## Server obligations

Order commits within each service and tenant. Every stamped change must be
visible to every subsequent read claiming its revision or higher, including
the total, authorization and ordering decisions. Never compare counters from
different scopes or reset one under a running client. Untracked dependencies
need their own invalidations. A revision cannot detect an event that never
arrives, so keep delivery gap detection and reconnect reconciliation enabled.

One PostgreSQL implementation updates a counter row for the tenant and
service in the same transaction as the write, then publishes only after
commit. The row lock serializes writers and rolls back with their data. A
sequence allocated before commit cannot guarantee that order. Read the
counter in the same snapshot as the data or bracket the entire primary
read with two counter reads and reject a change. Measure contention before
enabling this on a busy service.

## Identity and deletes

Use stable, non-recycled entity IDs. A service counter orders commits but
cannot identify the incarnation of a row that a user meant to edit. If a
backend can recycle IDs, enforce a generation or version precondition on
writes there. Delete and create notifications are invalidations. A create
notification alone cannot authorize an edit queued behind a successful
delete. The caller can issue a new edit after the delete settles and the
replacement is loaded.

## What the client knows

The largest observed revision of a service is a lower bound for subsequent
reads. It can reject a stale answer or acknowledgement. Only a query's own
committed answer covers its notifications. After a stamped read, consecutive
complete patches may use the existing window rules. Those rules can still
require a refill for membership, totals, sorting or projections. A gap or
an intervening answer prevents buffered patches from overwriting the newer
state. Other uncovered notifications request reconciliation. A 403 or
404 on an opted-in detail clears its previous result. Related dependencies
and cursor chain rebuilds may conservatively ask again.

Run `npm run ava -- test/replication-model.test.ts test/revisions.test.ts`
to exercise ordinary answers, stamped invalidations, complete patches and unstamped fallback. The model checks
bounded histories. It cannot prove end-to-end delivery or production
performance.
