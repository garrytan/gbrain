# Shadow seal: credit for this process's own followed writes

Status: design, with failing tests. It replaces the statement-wrapping own-write count, which was parked because it
could lose data.

## Problem

A short `gbrain serve` session ends with a shadow seal only when the copied relations' write counters
(`pg_stat_user_tables`) did not move since the verified point (src/shadow/seal.ts). The session's own page and tag
saves move them, so the next session refuses the seal and runs a full pass, even though the follower applied every
one of those writes.

## Rule

The seal may credit a write only when all of these hold:

1. The write ran inside an outermost `engine.transaction` that the shadow wrapper followed
   (src/shadow/wrapper.ts `wrapTransaction`, with follow active and a frame). Nothing else gets credit:
   - top-level `engine.sql` / `.unsafe()` and any raw statement outside a transaction;
   - a single mapped member called outside a transaction (it runs in autocommit);
   - reserved connections: their raw statements and `conn.transaction` (the warm write lane);
   - nested transactions on their own (they count as part of the outermost one).
2. The transaction committed, and the follower's batch for it was published (`followScope` flushed the outermost
   frame). The ledger books the counts only after that point.
3. The published frame holds no `invalid` item and no relation-level item. Otherwise the whole transaction gets no
   credit.
4. Per relation, credit is given only for a relation the follower applies (a relation of the seed plan) for which the
   frame holds a rows item.
5. `page_projection_jobs` has no follower relation of its own. The follower carries a job row through the pages row
   of the same source and slug (src/shadow/seed.ts `relationRead`: the pages read joins `page_projection_jobs` on
   `source_incarnation` and `slug`). It is credited only when the frame holds a pages rows item, and only on the
   pairing that the census guard proves: every job row a credited transaction writes belongs to a page the frame
   names. A job row written or deleted outside a followed transaction (for example a projection worker that finishes
   a job) gets no credit and refuses the seal.

The counters are per relation, not per row. A credited relation is therefore only as exact as the follower's write
map (src/shadow/write-map.ts), which the live watermark already trusts. The census guard checks the row pairing on
the parity workload.

## How the count is read

No driver handles or pools are replaced, no statement text is parsed, and the count sends no BEGIN or COMMIT of its
own. PostgresEngine.transaction takes an internal request from the wrapper for an outermost followed transaction:

- START: before the callback runs, `SAVEPOINT gbrain_owc_<n>`, the counts read
  (`pg_stat_get_xact_tuples_inserted/updated/deleted` by relation oid, with the backend pid and `now()`), then
  `RELEASE SAVEPOINT gbrain_owc_<n>`.
- END: after the callback resolved, before COMMIT, the same read plus `pg_stat_force_next_flush()`, in its own
  savepoint.
- The savepoint is open only around its own read, never across a caller write. Its names use the reserved prefix
  `gbrain_owc_` and their own counter, never the driver's `s<n>` names.
- A read that fails (42501 under `SET LOCAL ROLE` included) sends `ROLLBACK TO SAVEPOINT` and `RELEASE`, and the
  transaction gets no credit. The caller's work, result and error are unchanged.
- If the callback rejected, or the transaction is already aborted, END sends nothing and there is no credit. The
  caller's own error and rollback reach the caller unchanged.
- No `SET CONSTRAINTS ALL IMMEDIATE`: a deferred trigger's write at COMMIT is not in END, so the counters end ahead
  of the ledger and the seal refuses.
- Cancellation goes through the caller's own statements, as with counting off; the count holds no query open, so a
  cancelled write keeps the connection.

END minus START is what the transaction adds to the global counters. The forced flush means the counts are in the
global counters before COMMIT answers, so a count is booked only after the database holds it.

## Seal side

`countSealWrites` turns the count on at connect and notes the carried token. `sealMark` and `quietSince` compare the
counters with the mark plus the credited own writes (`withOwn`), and refuse `relation_oid_changed` when a credited name
now means another relation.

The bookkeeping relations (`SEAL_BOOKKEEPING_RELATIONS`: `config`, the consumer heartbeat, the notifier lease and the
writer evidence) are left out of the credit, as they are left out of the counter compare. An own write to one of them
neither credits nor refuses the seal. `config` rows are still compared with the follower's copy (`config_differs`).

The END read runs after the engine's transaction scope has gone quiet (`runTransaction` in
src/core/page-state/transactions.ts), so a write that a nested scope of the same transaction still holds is in the
count too.

## Known limits

- page_projection_jobs is credited only through the page row it belongs to. A job write without its page item
  refuses the seal.
- A stats flush window: a backend that went idle less than a minute ago may hold unflushed counts of another
  client.
- A database restart disables credit until the process restarts.
- The START read takes the transaction's snapshot. After it, `SET TRANSACTION ISOLATION LEVEL`, `SET TRANSACTION
  SNAPSHOT` and `DEFERRABLE` fail with 25001; `READ ONLY` and `READ WRITE` still work. So a transaction whose first
  statement changes its isolation opens with `readOnly: true`, which the count skips (it holds no writes to credit).
  `test/e2e/own-write-count-postgres.test.ts` shows both: the 25001 refusal in a counted read-write transaction, and the
  `readOnly` transaction that runs with no count statement. The four pure-read transactions in `src` that set their
  isolation first open with `readOnly: true` for this reason.
- Obsolete seal tokens and ledger buckets are not freed during a process's life.

## Tests (PostgreSQL 16 and 17)

- The statement-wrapping defects: an explicit BEGIN on a pool of one, a quoted `--` before BEGIN in reserved raw
  text, 42501 under `SET LOCAL ROLE`, top-level `engine.sql` DML, `page_projection_jobs` without its pages item,
  reserved autocommit, and cancellation timing.
- A rolled-back transaction, the reserved `conn.transaction` lane, a failed BEGIN, a changed relation oid and a
  42501 flush.
- The savepoint rules: an aborted transaction, a 42501 read, a name clash with caller savepoints, and a failed read
  between two caller writes.
- The census guard with a test-only member that writes a job row with no pages item.
- The foreign-write test (same application_name included) and the short-session test.
