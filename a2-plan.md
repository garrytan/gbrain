# A2: managed failback

Worktree `/var/tmp/managed2/a2`, branch `vorflux/managed-slice-a2`, base `8f6671e9ca` (A1 frozen). Research only. No code is changed.

## Approach

Failback of a managed brain must bring back two things: the page content (failback does this today) and the managed state in the `persistence_*` tables (failback does not do this today). A2 adds the second part. It does not change the unmanaged path.

The design mirrors the A1 forward carry in reverse:

- The Rust store gets one new read-only call, `carryManagedExport`. It returns the native records of each carried `rows` relation as primary-shaped rows, in bounded pages. It writes nothing, so the Rust store stays a recovery point, as the guide says today.
- A new module, `src/core/engine-swap/managed-failback.ts`, reads every relation through that call. It upserts and deletes rows on the old primary by primary key. It works inside one run-bound maintenance context per transaction. That context passes the graduation fence and declares the writer scope. The writer guard stays on. Nothing turns triggers off.
- The mode record (`persistence_brain`) is written last, after the content copy and the managed copy pass verification.
- Verification compares a per-relation digest of the Rust export with the same digest of the primary rows, read again. Any difference fails closed: the config stays on Rust, the primary stays fenced at `cutover`, and the record names the relation.
- Before any write, the run refuses by name when the Rust store has managed work that is not finished, a foreign host binding, a changed identity or a changed publication flag.
- The `engine.swap.managed` / `GBRAIN_SWAP_MANAGED=1` switch gates the managed path. With the switch off, a managed failback refuses `managed_storage` before any write.

Rationale:

- The knowledge base says there is no row-level path out of the Rust store. The shadow digests are stale after the swap. So a new native export is the only way to read the managed state. Served BrainEngine members do not return it (see Q2).
- An export that writes nothing needs no format bump and keeps the Rust store unchanged.
- A context that declares the scope, and not a trigger bypass, is what "keeps the writer guard" means in the approved plan. `graduation-copy.ts:185` and `:225` use `session_replication_role = replica` or `DISABLE TRIGGER`. A2 must not use them.

Size: about 1,000 source lines (about 340 Rust, about 660 TypeScript) and about 1,100 test lines. That is inside the 1.2K budget and far below the 5K line that needs a DECISION.

## Design and important details

### Q1. What happens today when an A1-swapped managed brain fails back

This is read from the code at `8f6671e9ca`. I did not run it. Test T1 below proves it red.

State of the old primary after an A1 swap:

- `persistence_brain.enabled` stays true. `src/core/engine-swap/run.ts` only reads the primary's managed tables. It never writes them. `withholdManagedMode` (`managed-carry.ts:95-97`) clears the mode on the Rust store only.
- The graduation fence trigger `gbrain_graduation_fence` is enabled on every table, and the graduation row is at `cutover` (`fence.ts:46-72`, `:94-100`).
- The writer guard `gbrain_require_managed_writer` is still installed. It reads `persistence_brain.enabled` (`writer-guard-schema.ts:13-21`).
- The `persistence_*` rows are frozen at swap time.

What `runFailback` does (`failback.ts:214-278`):

1. It checks the record (`:104-118`), the writers (`:219`) and the routes (`:221`). It checks the plan hash (`:224`) and saves `planned` (`:231`).
2. `copyBack` (`:232`, no try/catch) runs each write in `withGraduationRun` (`failback-copy.ts:212-283`). That sets only `gbrain.graduation_run`. It does not set `gbrain.write_sources`, `gbrain.git_protocol` or `gbrain.topology_change`.
3. The first page, tag, take, fact or timeline write meets the guard. `target_source` is not in `gbrain.write_sources`, so the guard raises `writer_coordinator_required` (`writer-guard-schema.ts:85-92`). A source checkpoint change raises it at `:43-48`, and a source insert raises it at `:51-55`.
4. The error is untyped and nothing catches it. The record stays at `failback.state: planned` with `error: null`. The config stays on Rust because the switch never ran. Rust keeps authority by accident, and the user gets no named refusal.

With no content difference, failback succeeds. But every managed row that Rust wrote after the swap is silently left at its swap-time value on the primary. This includes requests, effects, worktrees, bindings, counters, checkpoints and the mode epoch. `failbackLosses` (`failback-read.ts:327-345`) lists those tables only as `not_carried_tables`.

Two more gaps:

- The CLI checks only other processes (`writersOf`, `src/commands/engine-swap-failback.ts:85-92`). It does not check queued managed work in the Rust store.
- A page that is new on Rust gets a new primary id (`new_row_ids`, `failback-copy.ts:116-118`). A copied `persistence_requests.page_id` would point at the Rust id.

### Q2. Which persistence state Rust can change, which native reads exist, what to add

The A1 carry moves 16 relations (`MANAGED_CARRY_KEYS`, `src/core/engine-sql/managed-carry-tracking.ts:73-95`; Rust `SPECS`, `rust/crates/gbrain-store/src/persistence/carry/rows.rs:795-1110`).

Relations that Rust writes natively after the swap (13 `rows` relations, one native record per row; `native()` at `rows.rs:77-157` gives each key and prefix):

| Relation | Rust native record |
|---|---|
| `persistence_brain` | mode record (`brain_mode_key`) plus `FORMAT` brain id and creation time plus the publication flag |
| `persistence_worktrees` | `worktree_key` |
| `persistence_host_bindings` | `host_binding_key` |
| `persistence_source_bindings` | `source_binding_key` |
| `persistence_requests` | `keys::request`, `RequestRecord` with `extra` |
| `persistence_effects` | `effect_key`, `EffectRecord` |
| `persistence_counters` | counter record |
| `persistence_local_writers` | `keys::writer` |
| `persistence_topology_changes` | `change_key` |
| `persistence_worktree_refreshes` | `refresh_key` |
| `sync_wanted_markers` | `marker_key` |
| `op_checkpoints` | `turn_key` |
| `op_checkpoint_paths` | `CHECKPOINT_PATH` key |

Derived relations (3), which the store does not keep as rows:

- `git_canonical_brain`: the primary recomputes it with a trigger on `sources` (`pglite-fresh-schema.generated.ts:540-553`). Copying the sources back sets it.
- `persistence_writer_protocols`: no Rust code writes registrations after the swap (no match outside `persistence/carry/` and `seed/`). The primary rows stay valid. A worktree whose owner epoch changed on Rust must register again before it publishes shared skills. The primary trigger refuses it until then (`gbrain_guard_request_protocol`).
- `persistence_consumers`: the inventory class is `discard` (`graduation-inventory.ts:262`). It is not copied back.

Native reads that exist today:

- `readManagedModeRows`, `readPersistenceBrainId`, `readWriterAdminState`, `listLocalWriters`.
- The graduation blocker reads, served on Rust (`src/core/rust-engine/store-members/graduation-drain.ts`): `listGraduationPendingRequests`, `listGraduationTopologyRecoveries`, `listGraduationEffectRecoveries`, `listForeignHostBindings`. `graduationBlockers` (`src/core/persistence/graduation-drain.ts:32`) uses them.
- `carryManagedEntries` and `carryManagedDigest`. They return the A1 digest entries only. Those entries do not change after the swap, so they are stale.

No served read returns full rows of the 13 relations. A2 must add one export.

Rust and napi additions (about 340 lines, no format bump, no new record kind):

- New file `rust/crates/gbrain-store/src/persistence/carry/export.rs` (about 260 lines). It has one `to_row` function per `rows` relation, which is the reverse of `put_*` in `rows.rs`. Each function emits every column in the relation's `columns` list:
  - Timestamps as ISO-8601 with microseconds through `crate::env::iso`.
  - UUIDs in lower case.
  - JSON values as stored (`rust/docs/store/persistence.md`, "Numbers in jsonb columns").
  - `RequestRecord.extra` columns by `REQUEST_EXTRA`.
  - When a native record has no value for a column, the function emits the default that the native readers use. A column with no such default refuses `carry_export_incomplete: <relation>.<column>`.
  - `persistence_brain` is built from the mode record, the `FORMAT` brain id, the creation time (`writer_version_cutoff`) and the publication flag (`writer_protocol_floor`, `skill_bundles_enabled`).
- `rust/crates/gbrain-store/src/persistence/carry.rs` gets `pub fn carry_managed_export(&self, relation, after: Option<&str>, limit: usize) -> Result<CarryExport>` (about 50 lines).
  - It reads under one `self.read()` snapshot per page. Pages go in native key order.
  - `after` is the hex native key of the last row of the previous page.
  - `limit` is at most `MAX_EXPORT_ROWS = 1000`. A larger value refuses `invalid_argument`.
  - A derived relation, or a relation that is not carried, refuses `invalid_argument` and names it.
  - It does not take a seed id and does not go through `Store::write`, so any swap fence state allows it.
  - Result shape: `CarryExport { rows: Vec<Map<String, Value>>, next: Option<String> }`.
- `rust/crates/gbrain-napi/src/families/managed_carry.rs` gets `carryManagedExport(relation, after, limit)` (about 20 lines).
- Rust tests: about 250 lines in `rust/crates/gbrain-store/src/persistence/carry/tests/export.rs`.

TypeScript plumbing (about 50 lines):

- `src/core/rust-engine/store.ts`:
  - Add the `carryManagedExport` member type and binding (`:161-181`, `:436-442`).
  - Add the name to `CARRY_MEMBERS` (`:456`), so an older addon drops the member and the caller refuses by name.
- `src/core/rust-engine/store-members/transactions.ts:266-268`: add `refuseSeed('carryManagedExport')`.
- New file `src/core/rust-engine/managed-export-op.ts` (about 30 lines). It follows `swap-fence-op.ts`: `engineManagedExport(engine, relation, after, limit)` gets the store through `engine.openStore('engineManagedExport')`.
  - It is not a BrainEngine member and not an owner-IPC whole operation. Failback already refuses when another process owns or uses the store (`writersOf`). So this process always owns the store, and the call never needs to go to another owner.
  - This keeps the change out of `engine.ts`, the member tables, the coverage and RLS goldens, and the owner-IPC classes.

### Q3. Copy-back design

#### Which failback is managed

`managedFailback(record, primary, rust)` is true when any of these is true:

- `record.managed_carry?.verified` is set.
- `readManagedMode(primary)` is true.
- `readManagedMode(rust)` is true.

An unmanaged failback runs the code of today, byte for byte.

#### Switch gate

`managedSwapSwitch(primary, env)` (`plan.ts:174`) decides. With the switch off, both `planFailback` and `runFailback` throw `managedStorageError('switch_off', { stage: 'failback', ... })` before any read of the export and before any write. Add `'failback'` to `ManagedRefusalStage` (`refusals.ts:113-115`). The fix text names `GBRAIN_SWAP_MANAGED=1` and `engine.swap.managed`, and says that the Rust engine keeps authority. A2 does not fall back to the unmanaged path, because that path fails with an untyped guard error and drops every managed row.

#### Preconditions, all read-only, before `save planned`

Each one refuses with `failback_unavailable` and a named `reason` code. There is no new top-level refusal reason.

- `managed_not_drained`: `graduationBlockers(rust, hostId)` returns a blocker. Blockers are:
  - a non-terminal request,
  - a topology or effect recovery,
  - a foreign host binding,
  - the writer admin lock.

  The fix lists each blocker's `argv`, which the blocker reads already provide. Failback does not drain Rust itself, because a drain writes the Rust store (see D2). After this check, every exported request and effect is terminal, so no copied work runs again on the primary.
- `managed_identity_changed`: the exported `persistence_brain.brain_id` or `writer_version_cutoff` differs from the primary row.
- `managed_publication_changed`: `writer_protocol_floor` or `skill_bundles_enabled` differs. The primary trigger `gbrain_protocol_activation` refuses a lower floor, and an activation needs `gbrain.writer_quiesced`. A2 does not copy a publication change.
- `managed_source_identity`: one of these is true:
  - a source was added on Rust (`diff.sources.add` is not empty), or
  - an exported `source_incarnation` (from bindings, requests, effects or topology changes) differs from the primary `sources.incarnation`.

  Failback does not copy `sources.incarnation` (`failback-read.ts:64`), so such rows would point at the wrong incarnation.
- `managed_unbounded`: a relation exports more than `MANAGED_FAILBACK_MAX_ROWS = 1_000_000` rows. Failback keeps one sort key and one digest per row in memory.
- `managed_export_unserved`: the addon has no `carryManagedExport`.

These checks also run in `planFailback`. So the plan shows the refusal before the user approves a hash.

#### Run-bound maintenance context

Add `withFailbackWrite(primary, runId, sourceIds, fn)` in `managed-failback.ts`. In one transaction, it does this:

1. `withGraduationRun(primary, runId, ...)` (`graduation-schema.ts:154-160`). This passes the fence for this run only.
2. `setWriteContext(tx, { sourceIds, requestId: null, principalKind: 'local_cli', principalId: 'engine-swap-failback', tier: '', origin: '' })` (`engine-sql/transaction-settings.ts:83-88`). This sets `gbrain.write_sources` and `gbrain.git_protocol='1'` with `set_config(..., true)`. The values are local to the transaction.
3. `applyTransactionSettings(tx, ['gbrain.topology_change'], ['on'])`. This matches the precedent in `backup/snapshot.ts:284`.

`sourceIds` is the union of source ids on both engines, so archived ones are included.

No trigger is disabled, and `session_replication_role` is not changed. The guard still checks every row. It passes only rows whose source is in the declared scope, and only inside the run's transactions. A write from any other session still meets the fence and the guard.

On a managed failback, `copyBack` gets an optional `write` argument. Today it calls `withGraduationRun`. With the argument, it calls `withFailbackWrite`. The unmanaged call does not pass the argument, so its statements stay the same.

#### Copy order and steps

- Use `copyOrder(primary)` (`graduation-inventory.ts:365-371`) filtered to the 13 `rows` relations. This gives parents before children: worktrees, then bindings, then requests, then effects. Deletes run in the reverse order. This follows the approved Big decision 3: the graduation inventory is the single list. Class `carry` and `rebind` are copied. Class `discard` (`persistence_consumers`) is named, not copied.
- Host bindings: after the `managed_not_drained` check, only bindings of this host remain (`listForeignHostBindings`). They are copied as they are, because failback runs on the same host. Failback does not rebind them (see D5).

Steps in `runFailback` (managed path; new steps are in bold):

1. Checks (as today), then **managed preconditions**, then the plan hash, then `save planned`.
2. `copyBack` content, under `withFailbackWrite`.
3. **Managed copy.** For each relation except `persistence_brain`:
   1. Page through `engineManagedExport` (1,000 rows per page). Upsert each page in one `withFailbackWrite` transaction with `INSERT ... ON CONFLICT (<pk>) DO UPDATE` and typed casts from `tableColumns(primary, relation)`.
   2. Keep `(sortKey, rowDigest)` per row (`src/shadow/follow-digest.ts`). The digest is taken over the Postgres-text form of the exported row (`canonicalRowText`, `jsonbText`, `graduation-digest.ts:44-85`).
   3. Then read the primary keys with `readKeysetRows` and delete the rows that the export does not have, in the reverse relation order.
   4. Remap `persistence_requests.page_id`. Map the Rust page id to the primary id of the same `(source_id, slug)`. The Rust page id comes from Rust `getPage` and the primary id from `pageIdOf` in `failback-copy.ts:116`. When the Rust page no longer exists, set `page_id` to NULL and count it (named loss `request_page_id_cleared`).
   5. After the upsert, set `persistence_requests_sequence_seq` and `persistence_effects_id_seq` above the maximum, as `upsertById` does (`failback-copy.ts:128`).
   6. Write `record.failback.managed.relations[]` with `{ relation, rows, digest }` after each relation.
4. `save copied`.
5. Content verify (as today), then **managed verify**. Read every relation again from both sides. Compare the row count and the relation digest per relation. A difference throws `failback_mismatch` with code `failback_managed_mismatch` and the relation names.
6. **Mode record last.** In one `withFailbackWrite` transaction:
   1. `SELECT ... FROM persistence_brain WHERE singleton=1 FOR UPDATE`.
   2. `UPDATE` sets `enabled`, `mode_epoch` and `activated_at` from the export.
   3. Read the row back and compare its digest with the export.

   Record `managed.mode = { enabled, mode_epoch, at }`. The identity columns and the publication columns are equal by precondition, so the `gbrain_protocol_activation` trigger does not fire.
7. `reverseFingerprints`, then `save verified`.
8. Late writer check, then `restoreAuthority` (as today).
9. Last diff. The managed part adds the managed verify and a mode check. On a mismatch, it calls `switchAuthority(record.rust_store)` and throws `failback_mismatch` (as today, `failback.ts:254-261`).
10. `save switched`, release, probe and `succeeded` (as today). The release in `failback.ts:264-267` drops the fence and sets the graduation row to `rolled_back`. The writer guard stays on. The brain is managed on the primary again.

A managed error that has no type during steps 2, 3 or 6 is caught. The code calls `fail(record, deps, code, 'failback_unavailable')` with the Postgres error code word (for example `writer_coordinator_required`) and then throws a typed refusal. So the record says why it stopped. This catch is only on the managed path.

#### Idempotent resume at each step

- Before the switch (`planned` or `copied`, or a crash in any copy transaction): today failback has no pre-switch `--resume`. The user plans again and runs again with the new hash. A2 keeps that.
  - The content copy writes only what still differs.
  - The managed copy upserts and deletes by primary key, so a second run gives the same rows.
  - The managed part of the plan hash covers only the Rust export digests and the precondition results. A kill during the managed copy does not change it.
  - Each page and each delete batch is one transaction, so a crash leaves only whole batches.
  - `planned` from an earlier attempt is replaced, as today (`failback.ts:229-231`).
- After the mode write but before the switch: the primary holds the Rust mode, the config still names Rust, and the primary is still fenced at `cutover`. No process can use the primary. A new run writes the same mode again.
- `switched`: `--resume` follows today's path. The managed last verify runs in the resume, so a Rust write made after the kill (with the writers check passed) fails closed.
- After `rolled_back` but before `succeeded`: as today, the resume runs the probe again.

#### Fail closed

Every refusal before `save planned` writes nothing. Every mismatch after it keeps Rust authority: before the switch the config was never changed, and after the switch `switchAuthority` puts it back. The Rust store is never written in any case.

#### Record shape (byte bar)

`FailbackRecord` (`record.ts:93-103`) gets an optional field:

```ts
managed?: {
  relations: Array<{ relation: string; rows: number; digest: string }>;
  mode: { enabled: boolean; mode_epoch: number; at: string } | null;
  page_ids_cleared: number;
  at: string;
};
```

`FailbackPlan` gets an optional `managed` field:

```ts
managed?: {
  carried: string[];
  not_carried: Array<{ relation: string; why: string }>;
  losses: { request_page_id_cleared: number };
  export_digest: string;
};
```

In a managed plan, the 13 carried relations leave `losses.not_carried_tables`. An unmanaged plan and record never get the field. The CLI prints the managed lines only when the field exists (`engine-swap-failback.ts:98-125`, `engine-swap.ts:122`, `:342`).

#### Named losses and limits (managed plan)

- `persistence_consumers` is not copied (class `discard`). Consumers on the primary register again when they start.
- `persistence_writer_protocols` keeps its swap-time rows. A worktree whose owner epoch changed on Rust must register protocol 2 again before it publishes shared skills.
- `request_page_id_cleared`: the count of requests whose page was created and then deleted on Rust.
- JSON columns of terminal requests and effects (`intent`, `outcome`, `data`) are copied as they are. Any Rust page id inside them is history only. No queued work is copied, by precondition.
- The approved plan's accepted loss stays: a trigger disabled and enabled again inside one owner transaction cannot be detected.

Refusal codes, all with existing top-level reasons:

- `managed_storage` (`switch_off`, stage `failback`).
- `failback_unavailable` with one of these reasons: `managed_not_drained`, `managed_identity_changed`, `managed_publication_changed`, `managed_source_identity`, `managed_unbounded`, `managed_export_unserved`.
- `failback_mismatch` with code `failback_managed_mismatch`.
- Rust `invalid_argument`: `carry_export_incomplete` and a refused relation.

### Q4. Fail-first tests

Red on `8f6671e9ca` and green after, unless the test says otherwise.

New test `test/engine-swap-managed-failback.test.ts` (about 520 lines):

- It runs in two arms: PGLite always, and Postgres when `DATABASE_URL` is set, as `test/engine-swap-failback.test.ts` does.
- New helper `test/helpers/managed-failback-world.ts` (about 150 lines). It builds on `openFailbackWorld`:
  - The primary is managed and has worktrees, bindings, terminal requests and effects, counters and markers.
  - A second PGLite stands in for Rust.
  - `sqlManagedExport(standIn)` serves `export` from the stand-in's rows in the same shape as the Rust export.
- `FailbackDeps` gets `managedExport?` and `hostId?` for this purpose. Production uses `engineManagedExport`.

Tests:

- T1: a managed failback with pages, takes and facts changed on Rust, plus new requests, effects and worktree heartbeats, ends `succeeded`.
  - The primary content equals the stand-in.
  - Every carried relation digest is equal.
  - `persistence_brain.enabled` is true.
  - The `gbrain_require_managed_writer` triggers are still enabled.
  - Red on base: `writer_coordinator_required` with no type, and the record stays at `planned`.
- T2: the guard is kept, not bypassed.
  - In `beforeVerify`, the guard triggers are enabled (`pg_trigger.tgenabled`), and `session_replication_role` is `origin`.
  - A plain `putPage` from a second connection is refused.
  - Outside the run transactions, `current_setting('gbrain.write_sources', true)` is empty.
- T3: the mode record is last.
  - The stand-in mode is paused (`enabled` false, epoch + 1).
  - Kill in the managed copy, then check: the primary mode equals the swap-time mode.
  - Run again: the primary mode is false at epoch + 1.
- T4: kill and resume at each step. One parameterized case per point:
  - after `save planned`
  - inside the content copy
  - after each managed relation (13 points)
  - after `save copied`
  - after the mode write
  - after `save verified`
  - after `restoreAuthority` (`switched`, `--resume`)
  - after the release, before `succeeded`

  Each case ends `succeeded`. Each case has no duplicate rows, sequences above the maximum, and equal digests.
- T5: fail closed. `beforeVerify` changes one stand-in request.
  - The result is `failback_mismatch` / `failback_managed_mismatch`, and the relation is named.
  - The config engine stays `rust`, and the graduation row stays `cutover`.
  - The record error is set.
- T6: `managed_not_drained`. Run it for each blocker kind: a queued request, an effect recovery, a foreign host binding, the writer admin lock.
  - Plan and run refuse.
  - The primary digest of every table is unchanged.
- T7: each precondition refuses before any write: `managed_identity_changed`, `managed_publication_changed`, `managed_source_identity` (a source added on Rust, and a changed incarnation), and `managed_unbounded` (with a small cap injected).
- T8: switch off.
  - Plan and run refuse `managed_storage` with stage `failback`. Nothing is written.
  - With the switch on through env, and again through config, the failback succeeds.
- T9: deletes and order. A request and its effects removed on the stand-in are removed on the primary, with no foreign-key error.
- T10: `page_id` remap.
  - A request on a page created on Rust gets the primary id of the same `(source_id, slug)`.
  - A request on a page created and then deleted on Rust gets NULL, and the plan counts `request_page_id_cleared: 1`.
- T11: sequences. After failback, a new coordinated write on the primary gets `sequence` and effect `id` values above the carried maximum.
- T12: the managed plan lists the carried relations, `not_carried` (consumers and writer protocols) and the losses. The 13 relations are not in `not_carried_tables`.
- T13: byte bar (green on base and after; a guard, not fail-first). An unmanaged failback in both arms gives these results, equal to literals captured on `8f6671e9ca`:
  - `planFailback` JSON
  - the `record.failback` keys and values (with time and diagnostic fields masked)
  - the CLI text of `--plan` and of the run

  The existing `test/engine-swap-failback.test.ts` and `test/engine-swap-failback-cli.test.ts` pass with no change.

Real Rust (serial):

- `test/engine-swap-managed-failback-run.serial.test.ts` (about 260 lines). It reuses `open`, `managedRows`, `runManaged` and `killOnce` from `test/engine-swap-managed-carry-run.serial.test.ts`. Move them into `test/helpers/managed-carry-run.ts` (about 40 lines moved, no change in behavior).
  - Swap managed.
  - Write through the served Rust coordinator: a page edit, a new page, and a worktree heartbeat.
  - Fail back. The primary rows equal the export and the content, and the mode is managed.
  - Kill in the managed copy and at `switched`, then resume.
  - With switch off, the run refuses.
  - The Rust store bytes are unchanged (`snapshotStatus` / generation) after the failback.
  - Red on base: `writer_coordinator_required`.
- `test/engine-swap-run-postgres.serial.test.ts`: add one managed failback case for the Postgres arm (about 40 lines).

Rust (`cargo test -p gbrain-store carry::tests::export`, about 250 lines):

- Round trip of each of the 13 relations: carry rows, then export gives the same values.
- A native write after the carry shows in the export.
- Paging with `after` and `limit`, and a limit above the maximum refused.
- A derived relation and an unknown relation refused.
- The export is allowed under a `fenced` and an `accepted` fence, and the store generation is unchanged.
- `carry_export_incomplete`.

Run Bun with output to a file. For Rust, use `CARGO_TARGET_DIR=/home/ubuntu/.cache/cargo-target/a2`.

### Q5. Files and line estimates

Source (about 1,000):

| File | Change | Lines |
|---|---|---|
| `rust/crates/gbrain-store/src/persistence/carry/export.rs` | new: `to_row` per relation | 260 |
| `rust/crates/gbrain-store/src/persistence/carry.rs` | `carry_managed_export`, `CarryExport`, `mod export` | 50 |
| `rust/crates/gbrain-napi/src/families/managed_carry.rs` | `carryManagedExport` | 20 |
| `src/core/rust-engine/store.ts` | member type, binding, `CARRY_MEMBERS` | 12 |
| `src/core/rust-engine/store-members/transactions.ts` | `refuseSeed` | 2 |
| `src/core/rust-engine/managed-export-op.ts` | new | 30 |
| `src/core/engine-swap/managed-failback.ts` | new: detect, preconditions, context, export pager, copy, delete, remap, sequences, verify, mode last | 380 |
| `src/core/engine-swap/failback.ts` | managed gate, steps, catch, last verify, plan field | 80 |
| `src/core/engine-swap/failback-copy.ts` | optional `write` context argument | 15 |
| `src/core/engine-swap/failback-read.ts` | managed losses variant | 25 |
| `src/core/engine-swap/record.ts` | `FailbackRecord.managed` | 15 |
| `src/core/engine-swap/refusals.ts` | stage `failback` and its text | 15 |
| `src/core/engine-swap/plan.ts` | gate helper for stage `failback` | 10 |
| `src/commands/engine-swap-failback.ts` | deps (`managedExport`, `hostId`, switch env), plan lines | 35 |
| `src/commands/engine-swap.ts` | status line for managed failback | 8 |

Tests (about 1,100): see Q4. Two new TypeScript test files and one helper (about 930), edits to two serial files (about 80), and Rust tests (about 250, counted separately from source).

Docs (about 120 lines):

- `docs/guides/engine-swap.md`:
  - `#failback`: add a "Managed failback" subsection with the steps, the context, the mode record last, the switch, and the losses.
  - `#managed_storage`: add stage `failback`.
  - `#failback_unavailable`: add the six reasons.
  - `#failback_mismatch`: add the managed code.
- `rust/docs/store/persistence.md`, "Managed carry": add "Export (failback)". It reads only, needs no seed id, and adds no format number.
- `rust/docs/store/swap-fence.md`: one line saying that the export is not fenced, because it reads only.
- The gbrain knowledge note "Copying data OUT of a Rust brain": the managed relations now have `carryManagedExport`. Update it after the slice lands, not in the slice.

### Q6. Risks and open decisions

Decisions that need a ruling:

- D1 (RULING): Switch off on a managed failback. Recommended: refuse `managed_storage` with stage `failback`. The other option, running the unmanaged path, fails with an untyped guard error today and would drop all managed rows if it got past it.
- D2 (RULING): Managed work not finished on Rust. Recommended: refuse `managed_not_drained` (read-only) and name the blocker commands. The other option is to run `drainForGraduation(rust)` inside failback. That needs no user step, but it writes the Rust store and breaks "the Rust store is never written; it stays as a recovery point".
- D3 (RULING): Requests on pages created on Rust. Recommended: remap `page_id` by `(source_id, slug)`, and clear it with a named count when the page is gone. The other option is to refuse any request whose page id is not a seed id. That is simpler, but almost every managed brain writes new pages, so it would block most failbacks.
- D4 (RULING): Publication or identity changed on Rust. Recommended: refuse (`managed_publication_changed`, `managed_identity_changed`). Copying a publication change needs `gbrain.writer_quiesced` and protocol-2 rows that Rust does not keep.

Decisions taken (no ruling needed unless you disagree):

- D5: No host rebinding. Failback runs on the swap host, foreign bindings already refuse through `listForeignHostBindings`, and local bindings copy as they are.
- D6: No Rust swap fence during failback. Installing one would replace the swap run's `accepted` marker (`swap_fence.rs:143-161`). The writers check, the late writer check and the managed last verify close the window.
- D7: No format bump. The export reads only and adds no record kind (`persistence.md`, "Store format").
- D8: The export is an in-process store call (`managed-export-op.ts`), not a BrainEngine member or owner-IPC operation. This is smaller and safer for the member, golden and IPC tests. The cost: a caller that is not the owner cannot use it. Failback is always the owner.

Risks:

- R1: A native record can lack a column that the primary requires, such as `intent_bytes` on a request written natively. Mitigation: `carry_export_incomplete` refuses by name, and the Rust round-trip test plus the real-Rust test T1 cover requests written natively after the swap.
- R2: Postgres-text equality of exported values (timestamps, jsonb, numbers). Mitigation: the digest is taken over TypeScript canonical text (`canonicalRowText`, `jsonbText`) on both sides, under the `DIGEST_SESSION_SETTINGS` session (UTC, ISO), and T1 runs in both arms.
- R3: Memory for large journals, at one sort key and one digest per row. Mitigation: a cap of 1M rows per relation with `managed_unbounded`.
- R4: Other triggers on pages or facts (trust gate, purge guards) may need a setting that the context does not set. Mitigation: today's unmanaged failback passes them, and T1 covers pages, takes and facts in both arms.
- R5: Plan hash churn before the switch. This is the same as today. The managed part of the hash is stable, but the content diff part changes after a partial copy. The user plans again. T4 checks that this ends `succeeded`.

Noticed but not changed:

- An unmanaged failback has the same uncaught `copyBack` error path (`failback.ts:232`). Any non-guard SQL error there leaves `planned` with `error: null`. A2 adds the catch only on the managed path, to keep the byte bar. A follow-up could add it to both paths.
