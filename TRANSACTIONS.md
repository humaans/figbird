# Transaction stamps

Experimental. Figbird normally compares request times and `updatedAt` to work out whether an
answer already includes a change. When it can't tell, it reads again. A server that says which
transactions each answer has seen lets Figbird decide exactly.

```ts
const adapter = new FeathersAdapter(feathersClient, {
  snapshots: path => path === 'api/people',
})
```

The server opts in per message. Anything it leaves unstamped behaves as it does today.

## What the server sends

**Reads.** Figbird adds `__meta: { snapshot: true }` to the query of each `get` and `find`. Take a
snapshot before the first query that contributes to the answer, and wrap the result:

```js
{ $snapshot: '100:105:100,103', result }
```

**Events.** Send the transaction as the third socket argument. The second is left to the application:

```js
socket.emit('api/people patched', row, undefined, { id: '103', snapshot: '100:105:100' })
```

Postgres leaves the current transaction out of its own snapshot. Figbird always counts it as seen.

Both use Postgres's own text form, so no table, counter or lock is needed:

```sql
select pg_current_snapshot()::text;           -- before a read
select pg_current_xact_id_if_assigned()::text, -- in the transaction, after its last write
       pg_current_snapshot()::text;
```

`100:105:100,103` means every transaction below 100 is included, none from 105 on is, and 100 and
103 were still running. Figbird asks one question of it: has this answer seen that transaction?
If it has, the event is skipped for that query and older versions of a row are dropped.

A list with a snapshot no longer works out its own members from events. It shows new values for rows
on screen at once, and refetches when a change might add, remove or move a row. Unsaved edits still
apply immediately.

## Rules

- The snapshot must come before every query behind the answer, including permission checks.
  A snapshot that is too old only costs a refetch. One that is too new hides a change.
- Leave an answer unstamped if any part came from a cache or a read replica.
- Leave it unstamped inside a transaction that has uncommitted writes.
- Take an event's snapshot after the transaction's last write to its rows.
- Every write that changes an answer must send an event of its own. Without stamps a late event for
  something else can refetch a list and hide a missing one.
- Transaction ids belong to one database cluster. After restoring into a new cluster, clients must reload.
- The ids show clients how many transactions the cluster runs.

Stamps order what arrives. They do not reveal an event that was never delivered, so reconnects
still need a refetch or a stream position. Replies to writes are not stamped and still compare `updatedAt`.
