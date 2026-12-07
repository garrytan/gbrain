# The brain store: Transactions

Part of the store contract in [rust/README.md](../../README.md) ("The brain store"): the rules there apply to every method here.

The native store and addon provide explicit transaction handles, savepoints, commit, rollback and page-key
holds (`crates/gbrain-napi/src/families/transactions.rs`). `src/core/rust-engine/store-members/transactions.ts`
serves them as `engine.transaction`, `engine.transactionDirect`, `engine.lockPageKeys`, `readTransactionSettings`,
`applyTransactionSettings` and `declarePersistence`. The JavaScript callback, gating, re-entry and disconnect behaviour
below is that adapter's contract. `beginSnapshotRead` is not served and refuses with `engine_capability_missing`, so
the `transactions` capability is not reported even though these individual members are served.

`engine.transaction(fn, opts?)`, `engine.transactionDirect(fn)` and `engine.lockPageKeys(keys)` run on
the Rust engine with PGLite's observable behaviour. `fn` gets a transaction engine (a clone of the
engine); every member called on it reads the transaction's own writes, and the whole transaction
becomes visible to the brain in one commit, or not at all.

## The contract

1. **Commit or roll back.** When `fn` resolves, the transaction commits and `transaction` resolves
   with `fn`'s value. When `fn` throws, the transaction rolls back and the same error is rethrown.
   A commit that fails rolls back and rejects with the mapped store error.
2. **A nested transaction is a savepoint.** `tx.transaction(inner)` opens a savepoint. A throw in
   `inner` rolls back only the savepoint and rethrows; success releases it into the parent. An
   outer rollback also drops released savepoints. Sibling savepoints on one handle run one at a
   time.
3. **One writer at a time; readers never wait.** The engine gates writes in JavaScript. While a
   transaction is open, a write on the engine itself (outside `fn`) waits until the transaction
   ends. A read on the engine runs at once and sees the last committed state, never the open
   transaction's writes. The store also has a single writer, so the gate only keeps the wait in
   JavaScript instead of a blocked worker thread.
4. **Re-entry is refused.** Calling a member on the engine itself from inside its own `fn` would
   wait forever for the writer `fn` holds. It throws `internal_error` with reason
   `transaction_reentry` (`detail: "member=<name>"`) instead. Use the `tx` handle.
5. **`lockPageKeys(keys)`** needs a transaction, as on PGLite (`lockPageKeys requires
   engine.transaction()` outside one). Inside one it validates the keys as PGLite does (exact
   `sourceId`, a valid slug), drops duplicates and keys already held, sorts them, and checks each
   source: a missing source throws `PageSourceMissingError` (`Page source does not exist: <id>`);
   a page-key hint whose source incarnation changed throws `Page source was recreated: <id>`. The
   keys stay held until the transaction or savepoint that took them ends.
6. **`transactionDirect(fn)`** is `transaction(fn)`, as on PGLite.
7. **Ids are never reused.** An allocator (`next_*` counter) only moves forward. A rolled-back
   statement, savepoint or transaction keeps the highest value it reached, and a rollback writes
   that value back in its own commit, so an id taken in a rolled-back transaction is not handed out
   again, also after the brain is reopened. After a crash this holds in multi-user mode only, which
   reserves id ranges on disk (see the optimistic section below). One exception: in multi-user mode a
   commit refused with `write_conflict` gives its ids back in memory, while no later id was taken
   from the sequence, so its run again takes the same ids, as a Postgres transaction that waits on
   the row lock does (`occ_kv.rs`, "Id sequences"). No committed record ever holds a given-back id.
8. **Journaled writes roll back with the transaction.** A write request and its receipt are
   ordinary records in the same transaction: after a rollback the request was never admitted.
9. **Disconnect.** `disconnect()` waits up to 5 seconds for an open transaction to end. After that
   it rolls the transaction back and closes it. The pending `transaction` call rejects with
   `engine_closed`, and every later call on the `tx` handle gets `engine_closed`.
10. **One time per transaction.** Every row a transaction writes reads the time the transaction
    began, as PGLite's `now()` does, so two facts inserted in one transaction share `created_at`.
    The time moves on again for the next transaction.
11. **Error codes** are the existing ones: `invalid_state`, `store_closed` (mapped to
    `engine_closed`), `source_not_found`, `source_changed`, `internal_error`, `cancelled`.
12. **Transaction-local settings.** `applyTransactionSettings(names, values)` and
    `readTransactionSettings(names)` are `set_config(name, value, true)` and
    `current_setting(name, true)`:
    - Inside a transaction, a setting reads back what was last applied in it. The six write trust
      settings and the three attribution settings (`gbrain.write_request`,
      `gbrain.write_principal_kind`, `gbrain.write_principal_id`) go to the write context on the
      transaction's handle ([`write_trust.md`](write_trust.md)). The store also holds
      `gbrain.guest_note` and the managed writer scope settings (`gbrain.write_sources`,
      `gbrain.git_protocol`, `gbrain.topology_change`), and its managed writer guard reads them there,
      but the engine does not forward those: `gbrain.write_sources`, `gbrain.git_protocol`,
      `gbrain.persistence_protocol` and `gbrain.writer_quiesced` stay on the transaction in
      TypeScript (`RustTransactionScope.settings`), and `gbrain.guest_note` and
      `gbrain.topology_change` refuse with `engine_capability_missing`.
    - Any other custom name Postgres accepts, `gbrain` and one or more simple identifiers
      (`^gbrain(\.[a-z_][a-z0-9_]*)+$`), stays on the transaction too, unless schema SQL reads it.
      The names the schema's triggers and functions read and no store writer reads yet
      (`gbrain.materializing_revision`, `refresh_barrier`,
      `trust_generation_bumped`, `graduation_run`, `shadow_capture_n`) refuse, so a caller never sets
      one that changes Postgres and nothing here.
    - `plan_cache_mode` stays on the transaction too, for the belief batch probe
      (`readLedgerSource` with `batch`). It reads `auto` when unset, inside a transaction or not,
      and an apply takes `auto`, `force_generic_plan` or `force_custom_plan` (any case, kept in
      lower case) or throws `invalid value for parameter "plan_cache_mode": "<value>"`. The store
      has no planner, so the setting changes nothing else.
    - They end with the transaction. A savepoint rollback restores them; a release keeps them.
    - On a rollback-only transaction every read and apply refuses with the store's aborted error
      (`invalid_state`, "the transaction is aborted: ..."; 25P02 on PGLite and Postgres), custom
      and planner names included, and changes nothing. Only a malformed name is refused first, as
      PGLite and Postgres check the name before they send the statement; an invalid planner value
      or a name this engine does not keep (`engine_capability_missing`, below) gets the aborted
      error, as the statement that would check it never runs. A call checks the
      store (`checkTransaction`, or the write trust members, which check first) and only then reads
      or changes the settings it keeps, with no wait between the check and the change.
    - Settings calls on one transaction take effect in the order they were made, as statements on
      one connection do: a read, apply or savepoint made while an apply runs waits for it, so a
      read made right after an apply sees all of it and the later of two applies of one name wins.
      The names and values are copied when the public call is made, before it waits for admission
      (and on the owner client's rerun of the election), so a caller may reuse its arrays. A copy that
      fails (an array the caller revoked) ends the call as a rejection, not a throw. A read answers the
      names it copied; PGLite and Postgres size their answer by the array as it is when the read returns.
      Known gaps, unchanged from before this ordering and closed by a follow-up that gives each
      transaction one call queue: on Rust, a write that awaits work of its own before it sends its
      statement (a `putPage` with a `source_path` reads the source first) is ordered by when that
      statement is sent, so a trust change made while it waits takes effect first and the page is
      stored under the later tier, where PGLite and Postgres keep the tier from when the write was
      called; and a parent's settings call made while a nested transaction opens or rolls back can
      be saved or restored in part, because the savepoint saves and restores the trust settings
      and the settings map in separate steps.
    - Outside a transaction an apply keeps nothing, as a lone `set_config(..., true)` on PGLite.
    - A name never set reads `null`. A name set before on the engine reads `''`, as Postgres
      keeps a placeholder for it on the connection.
    - A name outside `^[a-z_][a-z0-9_.]*$` throws `Invalid transaction setting name: <name>`, as
      on PGLite. Any other name (`gbrain.`, `gbrain..x`, `gbrain.1x`, a name with no dot, a
      schema-read name) refuses with `engine_capability_missing`, reason `transactions`,
      `detail: "member=<m> capability=transactions setting=<name> outcome=none written=nothing"`.
    - Two transactions never see each other's settings. The store admits one write transaction at
      a time: a second `begin_transaction` waits for the writer, and each transaction's handle has
      its own context, which starts empty.
    - `readCurrentWriteTrust()` (`store-members/write-context.ts`) is `readTransactionSettings`
      for `gbrain.write_trust_tier` and `gbrain.write_origin`, returned as `{ tier, origin }`.
      PGLite and Postgres send the text `persistence/context.ts` `currentWriteTrust` always sent
      (`CURRENT_WRITE_TRUST_SQL` in `src/core/engine-sql/transaction-settings.ts`).
    - `setWriteContext(input)` (same file) is the coordinated write's context in steps: it reads the
      seven `WRITE_CONTEXT_SETTINGS` ('' where unset) and the persistence identity, and sets nothing
      when there is none. Otherwise it applies the source scope and `gbrain.git_protocol = '1'`, keeps
      an enclosing actor (one with a principal kind), and, for a declared tier, keeps an enclosing tier
      of lower nonzero rank and takes the declared origin or the enclosing one. PGLite and Postgres
      send `SET_WRITE_CONTEXT_SQL`, the one statement `withCoordinatedWrite` always sent.

An `AbortSignal` in `opts` is honoured before the transaction starts and while it waits at the
gate (`cancelled`); once `fn` runs the signal is ignored, as on PGLite.

## Read-only transactions

A write inside a read-only transaction rejects `read_only_transaction` ("cannot execute a write in a
read-only transaction"), and the statement leaves nothing. The TypeScript engine maps it to
Postgres's refusal: code `25006` (`read_only_sql_transaction`), message `cannot execute <member> in a
read-only transaction`. A transaction becomes read-only two ways:

- `opts.readOnly` at `transaction(fn, opts)`, Postgres's `BEGIN READ ONLY`. PGLite ignores
  `opts.readOnly`; this one is a deliberate divergence from it. Reads inside see a stable snapshot,
  and the commit writes nothing.
- Native `txBrain.setTransactionReadOnly()` inside the transaction, Postgres's `SET TRANSACTION READ
  ONLY`. Writes made before it stay and commit; every write after it refuses. The BrainEngine member
  `beginSnapshotRead({ readOnly: true })` still refuses on Rust; Postgres and PGLite serve it
  (`test/engine-landing-members.test.ts`).

## How it works

| JS (store binding) | Resolves | Mirrors |
| --- | --- | --- |
| `txBrain.beginTransaction(brain, readOnly?)` | `null`; binds `txBrain` to a new transaction on `brain`'s store. `store_closed` when `brain` is closed; `invalid_state` when `txBrain` is already open | `BEGIN` |
| `txBrain.savepoint()` | the new savepoint depth (1, 2, ...) | `SAVEPOINT` |
| `txBrain.releaseSavepoint(depth)` / `rollbackSavepoint(depth)` | `null`; only the innermost savepoint can end, any other depth is `invalid_state` | `RELEASE` / `ROLLBACK TO` |
| `txBrain.setTransactionReadOnly()` | `null`; every later write rejects `read_only_transaction`. `store_closed` once the transaction ended | `SET TRANSACTION READ ONLY` |
| `txBrain.checkTransaction()` | `null` while the transaction can run a statement; `invalid_state` ("the transaction is aborted: ...") once it is rollback-only, `store_closed` once it ended. Memory only. Every member on a bound store makes the same check before it runs, except `rollbackTransaction` and `clearWriteTrust`, which end the transaction and its context; the transaction settings and the transaction's end call it. The addon loader refuses an addon without it, or with an `abortedTransactionRevision` below the one its source needs (`rust_engine_addon_mismatch`, `engine_abi`) | an aborted transaction's refusal (25P02) |
| `txBrain.commitTransaction()` | the new commit version; releases the remaining savepoints | `COMMIT` |
| `txBrain.rollbackTransaction()` | `null`; a no-op once the transaction ended | `ROLLBACK` |
| `txBrain.holdPageKeys(keys, hinted)` | every held `[sourceId, slug]`, sorted | `pg_advisory_xact_lock` per key |

Every family method on a bound store runs inside the transaction. A transaction holds the store's
write transaction from begin to end. On top of it the store keeps layers of pending writes: one per
savepoint and one for the statement (a single member call) that is running. A read looks in the
statement layer, then the savepoints from the innermost out, then the base write transaction; a
scan merges the layers with the base in key order, in both directions, and a pending delete hides a
stored record. A statement that fails drops only its own layer, so the caller can catch the error
and carry on, as with a Postgres statement inside a transaction. A statement that succeeds merges
into the innermost savepoint, or into the base when there is none.

Some failures cannot be undone in place, so they leave the transaction rollback-only, as Postgres
leaves a transaction after an error ("current transaction is aborted", SQLSTATE 25P02):

- a statement, savepoint change, commit, read-only switch (`setTransactionReadOnly`), page-key
  change (`holdPageKeys`, `single_flight`) or a rollback that panics before it ends the transaction
  (in JavaScript the call rejects with `internal_error`);
- a store member that panics after its statements returned, including while the binding encodes its
  result for JavaScript (the binding's panic boundary calls `Store::abort_after_panic`, since a
  statement it ran has already merged);
- a statement's merge into the base that fails part way;
- id counters that cannot be written back after a failed statement or a savepoint rollback.

While a statement merges into the base, the transaction counts as rollback-only, so a merge that
stops part way (a store error or a panic) leaves it marked; the mark is cleared when the merge ends.
From then on every read, write, savepoint and commit on the transaction is refused with
`invalid_state`, and so is every `readTransactionSettings` or `applyTransactionSettings` call, an invalid planner
value or a name this engine does not keep included (item 12 above); only `rollbackTransaction` (or dropping the handle) ends it, and the rollback
keeps nothing the transaction wrote. A panic changes only memory while it unwinds: the running
statement's layer is dropped and the transaction is marked, with no store call. The id counters
the statement raised stay in memory, and the rollback writes them forward, so no id is reused.
After a failed statement, a raised counter that no open savepoint wrote goes back into the base as a
raise (`raise_counter`), not a direct write, so the id sequence keeps allocating inside a savepoint
and under concurrent writers. With concurrent writers, a transaction's next id is the larger of the
shared counter and any raise it has staged, since the shared counter does not see staged writes. An
id sequence that has reached the largest id refuses the next id with `invalid_state` and does not
wrap. A
panic after the store's commit is durable (while the engine publishes the seeded format) does not
change the result: the commit is reported, even when the panic's payload panics as it is dropped
and that second payload panics as well (it is never dropped).

Known limits: if the store's own commit panics, the outcome is unknown, as with a lost Postgres
COMMIT, and that commit's counter floors can be lost. A plain read on another thread can see a
running statement's uncommitted writes (only vector search waits for the statement). A native
`Brain` that runs a transaction on a pool of more than one worker can commit before a panicked
statement on another worker marks the transaction rollback-only. Every shipped path runs the
transaction on one worker (`TRANSACTION_POOL_THREADS = 1` in `src/core/rust-engine.ts`, pinned by
`test/rust-engine-transaction-pool-pin.test.ts`); the fix is tracked before the Rust engine can be
switched on by default and before a multi-user Rust server.

Page-key locks are kept in memory, per layer. The store has a single writer, so no lock record is
written; the `w` (lock queue) key tag stays reserved. A scan callback must not call the store
again: the layers are locked while the scan runs.

## Optimistic transactions (multi-user mode)

With multi-user mode on (`GBRAIN_RUST_MULTIUSER=1` or the brain's `engine.rust.multiuser` config row), the engine opens
every explicit transaction optimistically. `TxnMode::Optimistic` on any other brain (the switch off, or the
single-writer store) is refused with `invalid_state`; it never runs serialized in its place. The I-1 handle
`Store::begin_with` returns a `Transaction`: `Transaction::store()` reads and writes through it, `Transaction::commit`
(returning the frozen `CommitPosition`) and `Transaction::rollback` consume it and are the only ways to end it besides a
drop, and its bound store's `commit_transaction` / `rollback_transaction` refuse with `invalid_state`. The binding uses
`begin_bound`, whose bound store ends itself as before (`Store::begin_with` / `begin_bound` with `TxnMode::Optimistic`; the binding's
`beginTransaction(brain, readOnly, { mode: 'optimistic', deadlineAtMs?, retryKeys?, age? })`). Off, nothing here runs.

- The base is an ordinary write of the concurrent store: it reads from a snapshot, records every key and range it read,
  and its commit is validated in the ordered pipeline. Other writers do not wait for it. A refused commit
  (`write_conflict`) keeps nothing; the engine runs the callback again (at most 8 more times, then `revision_conflict`
  with reason `transaction_contention`). A rerun first queues for the keys earlier runs lost on (`retryKeys`), as a
  retried single write does. A rerun whose earlier run was refused a page key by wait-die (`write conflict on
  single-flight key <source>/<slug>`) queues for that page key when it begins (`retryPageKeys`,
  `TxnOptions::retry_page_keys`) and then holds it, so writers of one hot page wait in line instead of being refused
  over and over. The wait ends at the call or transaction deadline (`timeout`, `key_wait: ...`); with neither, it ends
  after `RETRY_PAGE_KEY_WAIT` (30 s, the brain server's default transaction time limit) and the rerun begins without
  the key. A wait-die refusal of a later key gives back the keys it took, and the rerun begins without them.
- A principal session's write transaction re-checks the session inside itself (`TxnOptions::scope`, the binding's
  `beginTransaction` option `scopeHandle`, set by `principal-session.ts` for every session call). Begin runs
  `Scope::revalidate` through the transaction, so the reads of the token record, its member and the brain owner are
  in its read set: a change since the gate refuses the begin `permission_denied` and opens nothing, and a change
  committed while the callback runs makes its commit `write_conflict`; the rerun's begin then refuses
  `permission_denied` and nothing was written. A transaction with no scope is unchanged.
- Layers keep `add_i64`, `add_u64_be`, `add_i64_or_remove` and `raise_counter` as typed operations and `counter_below` admissions as checks of their own;
  they reach the base only when the layer merges into it, so blind counter updates never conflict and a dropped layer
  leaves nothing. An admission is decided on the exact value the base's writes and the layers' leave, and keeps that
  operation and cap as its check: the commit fails `write_conflict` unless the latest value, with the operation
  applied, is still under the cap.
- An admission (`counter_below`) at a key a retried write holds waits for that write to end (`occ_kv.rs`). The
  transaction may hold page keys, so its wait ends `write_conflict` as soon as another transaction waits for one of them
  (`SingleFlight::someone_waits_on`, asked every 2 ms): the retried holder may be that waiter, and the two never wait for
  each other. The wait also ends at the earlier of the call's and the transaction's deadlines, even when the key is freed
  after it: `write_conflict` at the transaction's, and `timeout` reason `key_wait` at a call deadline that comes first (a
  statement's), since a rerun would queue for the key under the transaction's deadline only; a deadline that passes
  while the 2 ms check runs ends the wait the same way, not as a conflict. An admission that gets the
  key table only after its deadline does not go on, even when the key is free by then, and an admission that waits or
  gives up never passes a waiter already in line for the key.
  After a wait, an admission whose snapshot still refuses ends `write_conflict`; one that passes keeps its check as
  above. A base that holds retry keys of its own does not wait. The same wait comes first at a key a layer holds as a
  raise or a big-endian add; only a key a layer set outright decides on its own value with no wait. A retry takes no
  key once its deadline has passed, not even a free one, so a single write whose admission wait reached the call's
  deadline ends `timeout` reason `key_wait` and commits nothing.
- The first `write_conflict` a transaction sees dooms it: `transactionConflicted()` is true and its commit refuses.
- A transaction that ends without committing writes nothing back and raises the id sequences it advanced in a write of
  its own, so no id is handed out twice, also after a reopen.
- Each id sequence also reserves its ids on disk before it hands them out (the record file's `id_reservations`
  table, outside the commit sequence, 65536 ids ahead at a time), and the first allocation after an open starts at or
  above the reservation. So an id is not handed out twice after a crash, a kill or a forward write that never reached
  the disk either. A clean close gives back the unused part of each range, so a reopen numbers on with no gap; a crash
  skips at most 65536 ids per sequence: after a crash or a kill, the next id of each sequence can jump by up to
  65536 (up to 1024 before), and any output that shows a raw id shows that jump. Ids are 64-bit, so they cannot run
  out. Not covered: a promoted follower, whose copy carries no reservation (see `occ_kv.rs`, "Id sequences").
- `holdPageKeys` also takes the keys in the brain's single-flight table until the transaction ends: sorted; a
  transaction that holds no key, or is older than the holder and every waiter ahead of it, waits (bounded by the
  earlier of the transaction's deadline and the call's, then `timeout` reason `key_wait`); a younger one that already
  holds a key is refused and runs again keeping its age (`transactionAge()`). Waiters for one key take it first come,
  first served: a newcomer never takes a key ahead of a transaction already waiting for it. The same order holds for a rerun queued on its retry keys.
  A waiter that has read nothing reads on from after the holder's commit.
- `deadlineAtMs` is checked at each statement and when the commit runs; past it the transaction ends `timeout` reason
  `transaction_deadline`. Once the commit is handed to the pipeline, its answer is the result. A transaction the brain
  server runs for a client gets the earlier of its own deadline and the server's time limit (`transactionMaxMs`, 30 s by
  default), so a key wait inside it ends with that limit too.

On the JavaScript side the engine runs the transaction on its own one-thread pool, so reads on the
engine keep their own threads while the transaction is open.
