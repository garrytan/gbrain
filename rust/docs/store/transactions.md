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
   again, also after the brain is reopened.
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
      A call copies its names and values when it is made, so a caller may reuse its arrays.
      A settings call is held back until the writes that were running on the transaction (or nested
      transaction) when it was called have settled, so a write that awaits work of its own before it
      sends its statement (a `putPage` with a `source_path` reads the source first, and PGLite's
      `putPage` locks and reads the page first) is stored under the trust tier that was current when
      it was called, as on PGLite and Postgres. The hold ends when the write ends, whether it
      succeeds, fails, is refused or meets an aborted transaction. A write that a pending nested
      transaction holds back is not waited for, because the nested transaction's callback may be
      waiting on the settings call. While a held settings call waits, a write or settings call made
      after it waits for it too (one gate for the whole transaction, a parent and its nested
      transactions alike), so nothing overtakes it and the settings calls keep the order they were
      made in; a nested transaction opened after it saves the settings once it has run. The names
      and values are copied when the call is made, on the owner client's rerun of the election too.
      A savepoint saves and restores the settings map and the trust settings on the same chain as the
      settings calls, so a parent's call made while a nested transaction opens or rolls back is kept
      or undone whole, never half. A savepoint rollback writes '' only over a trust name an apply the
      store accepted has set. A limit shared with PGLite and Postgres, not closed here: a
      parent's settings call made while a nested transaction is still opening is ordered by when the
      parent's call was made, so the savepoint's rollback restores the settings saved when it opened.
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

- a statement, savepoint change, commit or page-key change that panics (in JavaScript the call
  rejects with `internal_error`);
- a store member that panics after its statements returned, including while the binding encodes its
  result for JavaScript (the binding's panic boundary calls `Store::abort_after_panic`, since a
  statement it ran has already merged);
- a statement's merge into the base that fails part way;
- id counters that cannot be written back after a failed statement or a savepoint rollback.

While a statement merges into the base, the transaction counts as rollback-only, so a merge that
stops part way (a store error or a panic) leaves it marked; the mark is cleared when the merge ends.
From then on every read, write, savepoint and commit on the transaction is refused with
`invalid_state`, and so is a `readTransactionSettings` or `applyTransactionSettings` call that names a trust
setting and reaches the write trust members (they check first; a batch with an invalid planner value fails TypeScript validation before that); only `rollbackTransaction` (or dropping the handle) ends it, and the rollback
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

On the JavaScript side the engine runs the transaction on its own one-thread pool, so reads on the
engine keep their own threads while the transaction is open.
