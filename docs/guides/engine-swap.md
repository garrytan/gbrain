# Moving a brain to the Rust engine: the engine swap

The Rust engine is opt-in. An existing brain moves to it by an engine swap, after a shadow has run beside the current
engine long enough to prove it gives the same answers (docs/designs/RUST_ENGINE.md, "Shadow mode and swap"). This
guide covers the read-only plan, the run for a PGLite or Postgres brain, and failback, the way back to the old engine.

**Say to your agent:** *"Is my brain ready to move to the Rust engine?"*

**Say to your agent:** *"Show me the engine swap plan and what still blocks it."*

**Say to your agent:** *"Move my brain to the Rust engine with the plan I just read."*

**Say to your agent:** *"Move my brain back from the Rust engine to the engine it used before."*

<a id="plan"></a>
## The plan

```bash
gbrain engine swap --to rust --plan          # the plan, read only
gbrain engine swap --to rust --plan --json   # one JSON document on stdout
```

`--dry-run` is an alias of `--plan`. The plan writes nothing and creates nothing. Before it opens anything it
resolves which brain was selected (`--brain`, `GBRAIN_BRAIN_ID` and a `.gbrain-mount` file are all honored). A mounted
brain is refused with `engine_swap_refused` (reason `team_brain`); only your own brain can be previewed. It then needs
a store that already exists: a PGLite store with no `PG_VERSION` file is refused with `no_brain` before any connection,
because connecting would otherwise initialize a new, empty brain. With a store in place, it opens the brain without
migrating it and reads whether the brain uses managed storage. A managed brain is refused with `engine_swap_refused`
(reason `managed_storage`) unless the build's Rust engine serves managed mode and the managed-swap switch is on (config
`engine.swap.managed`, or `GBRAIN_SWAP_MANAGED=1`, which wins when set; off by default). With the switch on, the swap
carries the managed-mode tables to the Rust store (see [the managed carry](#the-managed-carry)), so a managed brain comes
up managed on Rust. The switch stays off by default while managed swaps are new. The Rust engine holds managed storage on one
host; managed mode on a multi-user Rust store waits for the multi-user branch. With the switch on, a managed brain gets
its plan with a `managed_known_losses` list (one "known loss" line per entry in the text plan). It names one loss
today ([RUST_ENGINE.md](../designs/RUST_ENGINE.md) conflict row 74a): `gbrain sync` of a Google, meetings, Slack,
iMessage or Apple Contacts connector source refuses on a Rust brain before it asks the provider for anything, so
nothing is fetched or written. PGLite and Postgres run every kind. A GitHub connector source syncs on a Rust brain as
on PGLite (row 74, closed). Row mapping: rows 70/70a on rust-engine/multiuser = rows 74/74a on rust-engine/main; the
multi-user sync round renumbers multiuser to 74/74a. Removing a page in managed mode commits as on PGLite and Postgres (row 61a, closed), and a
managed write on a rooted source no writer has claimed yet claims it and commits as on PGLite (row 64, closed). An
unmanaged brain's plan does not carry the field. Otherwise it reads the worktree
refresh journal and the shadow status, and lists. The shadow status is the same document `gbrain engine shadow
status --json` prints for this brain; with no shadow for it, the verdict is `NOT READY` with reason `no_shadow`:

- the verdict, `READY` or `NOT READY`, and the refusal a run would give;
- one row per readiness criterion (below), each `pass`, `fail`, `missing` or, for criterion 8, `reported`;
- the environment variables set on this machine that can select the current engine (`GBRAIN_DATABASE_URL`,
  `DATABASE_URL`, `GBRAIN_HOME`, `GBRAIN_BRAIN_ID`), by name only, never their values;
- the launchd and systemd user service definitions with `gbrain` in their name, and which of those variables each one
  sets, by name only. A definition the plan could not read is marked `unread: "read_failed"` in the JSON plan and
  "unreadable, names unknown" in the text plan; it is not listed as setting none, so read it yourself;
- the free disk space where the brain lives;
- a plan hash that binds the verdict, each criterion's state, the routes and the readiness policy in force (an override
  applying or expiring changes it), and ignores the time and the free space.

The plan also prints:

- **The readiness policy** in force and its hash (below).
- **The capability report.** The capabilities the Rust engine serves, and, for each one your current engine reports
  that Rust does not, the engine members that refuse there.
- **The expected write pause.** An estimate of how long writes are refused during a run: the drain of pending requests
  plus two digest passes over the brain's rows, with the inputs it used. It is printed, never bound into the plan hash.
- **Blockers.** What the Rust engine cannot serve for this brain yet. A run refuses while any is listed:
  folder rules (`folder_rules_unserved`) and remote callers (`remote_access_unserved`).
- **The seed block** (`seed` in the JSON plan): `completion` (the seed's id and finish time), `gaps` (the rows on the
  primary the Rust store has no home for, counted by the plan itself: `source` `fresh`, `total`, `by_gap` and
  `observed_at`) and `named_losses` (one plain line each in the text plan). The plan reads the seed plan from the
  installed addon without opening the store (`Pool#seedPlan`), so it answers while the shadow runs; that read is
  advice, and the run compares it with the store's own seed plan behind the fence and refuses when they differ. When
  the count fails, `source` is `seed`, `fresh_error` says why, and the numbers are the seed's, which can be stale.
- The plan hash does not bind the seed block, `seed.named_losses` included: criterion 1's state carries the gap
  verdict, and a named loss is reported, not gated.

`READY` is evidence, not permission. A `NOT READY` plan can be read but not run. There is no readiness override; the only
dated policy change is criterion 1's shorter shadow minimum below, which the plan prints with its ruling and end.

<a id="run"></a>
## The run

```bash
gbrain engine swap --to rust --yes --expect <hash>   # run the plan with that hash
gbrain engine swap --status [--json]                 # the recorded run, without opening the brain
gbrain engine swap --to rust --resume [--json]       # continue a stopped run from its last state
gbrain engine swap --to rust --resume --expect <hash>  # continue it, approving the current managed plan for the run
gbrain engine swap --to rust --abort [--json]        # give a run up that has not moved authority (see below)
```

The command never prompts. Without `--yes` it answers `confirmation_required` (exit 3) with the plan hash to approve.
A run checks, before it writes anything: that the plan for the brain as it is now has the hash you approved
(`preview_changed` otherwise), the blockers above, the readiness verdict, the routes, that no other process holds the
brain (`brain_in_use`), and that the Rust engine addon loads. Then it goes through these states, each recorded (0600,
under `.gbrain/engine-swap/`) before the next starts:

1. **Checkpoint.** A PGLite brain: a copy of the data directory, written and verified: it loads into a fresh PGLite
   with the same row count in every table. A Postgres brain: a `pg_dump --format custom` of its database, verified
   when `pg_restore --list` lists data for every table. A later step checks its hash again and never uses a checkpoint
   that changed. See [the checkpoint](#checkpoint).
2. **Fence.** Pending requests are drained, then every table of the old brain gets a database-enforced write fence:
   a write that is not part of this run is refused. The fence stays after the swap; it is the way back.
3. **Verify.** A final reconcile copies anything the shadow missed, the Rust id counters are raised to at least the old
   brain's highest ids (sequence values included), a second reconcile must find nothing left to repair, the fingerprint
   probe must pass, and every copied relation must have the same row count and digest on both engines.
   Before the reconcile, the run counts again, behind the fence, the rows the Rust store has no home for (every table
   and column the seed does not copy or name as a loss); any such row refuses `verification_incomplete`, naming each gap
   and its count, and the old engine keeps authority.
4. **Switch and probe.** The Rust store gets a write fence ([the write fence](#write-fence)), the config file is
   switched to the Rust store, then a fresh `gbrain` process opens the brain the normal way and must report the Rust
   engine at that store. Only then is the store fence lifted and the run reports success. If the probe fails, the
   config is put back at once and both engines stay fenced, so nothing written during the wait is lost.

A run that stops (a kill, a full disk, a failed digest, a failed probe) keeps its last state and a diagnostic id;
`--status` shows them and `--resume` continues. Until the switch, the old engine keeps authority.

Shared-skill tokens are a named loss: catalog view tokens and cursors issued before the swap stop working once, as
after a restore. The Rust store makes its own token secret and derives its serving epoch from the brain id; holders read the catalog
again to get new ones. The plan names this loss when the brain has a `shared_skill_state` row.

<a id="checkpoint"></a>
### The checkpoint

The checkpoint is written under the gbrain home (`.gbrain/engine-swap/<brain>/checkpoint-<run>.tar` for PGLite,
`.dump` for Postgres), never in a brain repo. The directory is 0700 and the file 0600. It holds every page, fact and
token of the brain, so gbrain never prints or uploads it; the run record keeps only its path, size and SHA-256.

On a Postgres brain the run needs `pg_dump` and `pg_restore` at the server's major version or newer, and free space
under the gbrain home at least the size of the database (`pg_database_size`, an upper bound for the compressed dump).
Both are checked before anything is written (`checkpoint_unavailable`). The dump is taken before the write fence, so
a write that lands between the dump and the fence is in the fenced database but not in the dump: the fenced database
is the exact way back, and the dump protects against losing that database.

The run never deletes a checkpoint. Keep it until you have accepted the swap and no longer need the way back to the
old engine; then delete the file yourself.

When the config file holds the Postgres `database_url`, the switch moves it into a 0600 file beside the run record
(`previous-route-<run>.json`) and a failed probe or a rollback puts it back. The URL is never in the run record or in
`--status` output.

<a id="resume"></a>
### Resume

`--resume` re-checks what the previous steps left (the checkpoint hash, the fence) and continues from the recorded
state. A checkpoint file the run wrote but never recorded is replaced, never trusted. A second run of the same brain
is refused while one is recorded and not finished. A run whose write fence is not up yet (`planned`, `checkpointed`)
passes the same refusals as a new run before it continues: the plan is read again, so a blocker, a NOT READY verdict, a
route override or a missing addon that appeared since the refusal stops the resume and the record does not move. A run
that already succeeded has nothing to resume: `--resume` refuses it with `invalid_params` and points to `--plan`.

A run killed after the config named the Rust store resumes the same way: `--resume` finds the run by its store,
reopens the old engine from the run record (and the saved private route of a Postgres brain), and finishes. It reads
the store fence first: no fence (a run recorded before the fence existed) means fence, then probe; a fence still in
place means probe again; a fence the probe already lifted means the probe passed, so the run only finishes and never
rolls back. The probe on resume is the same fresh-process probe; a config change before `--resume` does not change it.

A run switched by a build without the store fence may already have writes on the Rust store. Its resume records
that (`unfenced_switch` in the run record) before it fences the store. If the probe then fails, the switch is not
undone: the config keeps naming the Rust store, every write stays refused, and the run stops `verification_incomplete`
(`unfenced_switch_probe_failed`). Fix what the probe names, then run `--resume` again.

<a id="abort"></a>
### Giving a run up: `--abort`

```bash
gbrain engine swap --to rust --abort [--json]
```

`--abort` ends a run that has not moved authority and leaves the brain on its current engine, taking writes. It is the
way out of a run that stopped behind the write fence for a reason a resume cannot fix: a managed carry that refuses
(for example `carry_json_inexact` or `carry_shared_publication_not_adopted`) on every resume.

- **When.** The recorded run is at `planned`, `checkpointed`, `fenced` or `verified`. A run at `switched` or later
  has moved authority and refuses `--abort`: finish it with `--resume`, or go back with failback. It also refuses when
  the config (the file, or the environment's database URL) no longer names the brain the run started from, or names
  the Rust store; a config file without the optional `engine` key names the brain its other keys name. It refuses with
  `brain_in_use` while another gbrain process holds the brain or is connected to its Postgres database. Nothing is
  changed when it refuses.
- **A managed run records every write until it ends.** Its change tracking stays on the brain until `--abort` or a
  finished run removes it, so every refusal of a managed run before the switch names `--abort` as the way out.
- **What it does**, in one transaction on the brain: drops the write fence, sets the run's source row to `abandoned`,
  and, for a managed run, removes the carry's change tracking. Then it lifts the write fence on the Rust store (a
  managed run's, or the one any run puts up at `verified`) and sets the run record aside as `run.aborted-<run id>.json`
  next to it. No row is changed or lost on the brain, and the recovery checkpoint stays.
- **Repeatable.** With no run record it exits 0 and says there is nothing to abort. A run that stopped half way through
  an abort is finished by running it again. `--abort` needs `--to rust`.
- **Before the next swap, reseed the shadow store.** The Rust store keeps the aborted run's carry state and refuses
  another run's carry with `invalid_state`, so run `gbrain engine shadow reseed` first.
- **Left behind.** The Rust shadow store may keep the carried `persistence_brain` row after a refusal at the end of
  the carry. The next run clears it at its `fenced` state; `--abort` does not.

<a id="write-fence"></a>
### The write fence on the Rust store

From just before the switch until the route probe passes, the Rust store refuses every write with
`engine_swap_write_fenced`, in every process that opens it: a cron sync, a served writer or a second `gbrain`.
Reads still work, and the probe only reads. The fence is a marker inside the store, bound to the run, so it survives
a kill and a restart.

The run sets, reads and lifts the fence through the process that has the store open, when one does (a
`gbrain serve`, the swap's own shadow process), so a long-running server never blocks the fence. When no process has
the store open, the run opens it for that one call. It never creates a missing store.

- After the probe passes, the run marks the fence `accepted` (writes are admitted again) before it marks the old
  engine cut over. `accepted` is the proof the probe passed.
- When the probe fails, the config goes back to the old engine and the store fence stays. The old engine is fenced
  too, so no write lands anywhere until `--resume` finishes the run.
- A store that another run still fences refuses the switch; nothing changes.

A refused write wrote nothing (a compound operation may have made earlier writes). The error names the operation and
the run. Read the run on the brain's host with `gbrain engine swap --status --json`, then finish it there with
`gbrain engine swap --to rust --resume`; retry the write after the run reports `succeeded`. A remote client cannot
finish the run: tell the brain's operator.

<a id="the-managed-carry"></a>
### The managed carry

With the managed-swap switch on, a managed brain's managed-mode tables (`persistence_brain`, the source bindings, the
deletion review holds and the rest) move to the Rust store as its own records, so the brain is managed on Rust after the
switch. The Rust store names the tables it takes in its managed carry plan; a store whose plan misses one refuses the
run with `managed_storage`. An unmanaged brain's run is unchanged: its seed plan never names these tables.

1. **Pre-copy** (before the write fence). The run turns on change tracking on the primary (triggers that record each
   changed key in a separate `gbrain_carry` schema), then copies every table in batches. The copy position is in
   the run record, so `--resume` continues where a stopped copy left off.
2. **Delta** (behind the fence). Each key that changed since the tracking went on is read again and copied, or deleted
   when the row is gone. A truncated table, or tracking that is no longer intact, is copied again in full.
3. **Verify.** Every table's row count and every changed row's digest must equal the primary's, and no record the
   Rust store built from a carried row may have changed since it was carried. The brain's mode record
   is held back from the Rust store during the final reconcile, so its writer guard does not refuse the reconcile's
   repairs, and it is copied last, after that reconcile. Any difference refuses the swap with the fence kept, and the old
   engine keeps authority.

Tracking that was dropped and installed again, hidden by row security, or changed in any other way reads as lost,
and the run copies every table again behind the fence. A brain that turns on shared publication keeps it only when every source
with a local path has an owner; otherwise the run refuses with `carry_shared_publication_not_adopted`. The tracking is
dropped when the run ends. Known loss: a tracking trigger that the table owner or a superuser disables
and enables again inside one transaction leaves no trace in the catalog, so the writes made while it was off are not in
the delta.

Named limits of the carry:

- **Numbers in `jsonb` columns.** The Rust store refuses a number it cannot hold exactly (`1.50`, `18446744073709551617`, more than about 17
  significant digits) with `carry_json_inexact` and rounds nothing.
  A row that holds one when the pre-copy reads it refuses the run before the fence. A row that gets one after the
  pre-copy, or any row of a run with no pre-copy, is first seen behind the fence: the run refuses there and keeps the
  fence, and the way out is [`--abort`](#abort). The run does not read the number's text from the primary earlier.
- **Git-canonical sources.** The check that the store holds as many git-canonical sources as the primary does reads the
  primary's own sources before the fence. A store copy that differs is found by the verification behind the fence, and
  the way out is [`--abort`](#abort).
- **Row-level security.** The carry's reads turn row security off for their transaction, so a role that policies hide
  rows from fails the read and does not carry fewer rows than the primary holds.
- **Request numbers.** The finish step moves the Rust store's request counter past the primary's, so a request number
  the primary handed out is not reused. The primary's counter is read from its sequence's `last_value`, which is exact for
  the schema's default of one value per cache. An addon built before that argument cannot do it: the run refuses at the
  finish (`carry_floor_ignored`) with the fence kept and the old engine in charge. Update the addon and resume, or use
  [`--abort`](#abort).
- **Restore.** A backup of a carried store restores like any other, except that a store holding an active local writer
  is refused as `archived_authority`.
- **Closing the new engine.** When the run closes the new engine's child process, it waits for the exit for up to 10
  seconds, then kills it and waits up to 2 more.

<a id="fingerprint-rule"></a>
### The fingerprint rule

Facts are deduplicated by a fingerprint of their normalized text (lower case, collapsed whitespace). Before authority
moves, in either direction, the run probes the Postgres or PGLite engine's fingerprint function against the Rust
engine's. The rule is the probe's own:

- If the server's `lower()` or whitespace class differs from the Rust engine on some characters, the run stops only
  when a stored fact holds one of them (`fingerprint_semantics_differ`, with the count of such facts, never their text).
- If no character differs, any mismatch in the probe's test corpus stops the run.

Stock Postgres differs from the Rust engine on dozens of rare characters (for example U+0085, next line, which the
Rust engine treats as whitespace and Postgres does not), on libc and ICU alike, so its probe always reports corpus
mismatches. A brain whose facts hold none of those characters is not affected and swaps. PGLite differs on none.

<a id="failback"></a>
## Failback: back to the old engine

Failback reads content through the owner connection. Only the brain owner's local CLI can start the operation.
Postgres uses the existing saved database credential and verifies exact database and table ownership before content reads.
An absent or non-owner credential refuses without role changes, restricted-role fallback, or a new stored secret.
PGLite owns its local database by construction; Rust requires the store owner, not an owner-socket client.
The owner connection stays inside failback. The command withholds content from progress logs and errors.

After a swap, the old engine is not kept current; failback copies the Rust store back under a write fence.

```bash
gbrain engine swap --to pglite --plan              # or --to postgres: what is copied back, every loss; read only
gbrain engine swap --to pglite --yes --expect <hash>
gbrain engine swap --to pglite --resume            # finish a failback that stopped after its switch
```

`--to` must name the engine the brain swapped from. Failback needs a succeeded swap whose old primary still records the
run at cutover (`failback_unavailable` otherwise). It reads the Rust engine only through the read calls it serves (the
page, tags, links, timeline, chunks with embeddings, raw data, takes, files of each page, then facts, open loops,
config keys and sources) and compares them with the same calls on the old primary. The Rust store's shadow digests
are not used: writes made after the swap never update them.

The plan shows, before anything is written:

- how many pages changed, were added or were removed on Rust, and the same counts for facts, open loops, config keys
  and sources;
- the two accepted losses with their counts: `page_version_collapse` (a page changed on Rust gets one new version on
  the old primary for all its Rust-side edits) and `new_row_ids` (a page created on Rust gets a new row id; facts,
  takes and files keep theirs);
- the closed list of what failback does not carry: every table of the old primary no Rust read call returns (its
  rows stay as they were at the swap) and every column of a carried table no read call returns;
- the known limits: the shadow digests above; files with no page, which no Rust read call lists; and a fact's fence
  row, event type, dimension and attribution columns, which no read call returns, so a fact added on Rust after the
  swap makes failback refuse by name (`failback_unavailable`) instead of losing them;
- the [fingerprint rule](#fingerprint-rule).

A run checks the plan hash (`preview_changed`), that no other process owns the Rust store or uses the old primary
(`brain_in_use`) and the routes. Then, each step recorded in the swap's run record:

1. **Copy.** Only what differs is written to the old primary, as the swap run, so its write fence lets these writes
   and no others through. The Rust store is never written; it stays as a recovery point.
2. **Verify.** Both engines are read again and must agree on every read call (`failback_mismatch` names the first
   parts that differ), and the reverse fingerprint probe must pass.
3. **Switch.** The config names the old engine again (and its saved Postgres `database_url`). A last read of both
   engines must still agree, or the config goes back to the Rust engine.
4. **Release and probe.** The write fence is dropped and the old primary's graduation row closed in one transaction,
   and a fresh `gbrain` process must open the old engine.

A brain that fails back can swap again later with a new plan.

<a id="failback-managed"></a>
### Failback of a managed brain

A brain that uses managed storage (see [`managed_storage`](#managed_storage)) fails back only with the managed-swap switch
on (`GBRAIN_SWAP_MANAGED=1`, or config `engine.swap.managed`); with it off the plan and the run refuse
`managed_storage` at stage `failback` before they read the Rust store. With it on, failback also copies the managed-mode
tables the Rust engine changed since the swap: `persistence_brain` (the mode record), `persistence_worktrees`,
`persistence_host_bindings`, `persistence_source_bindings`, `persistence_requests`, `persistence_effects`,
`persistence_counters`, `persistence_local_writers`, `persistence_topology_changes`, `persistence_worktree_refreshes`,
`sync_wanted_markers`, `op_checkpoints` and `op_checkpoint_paths`. The plan lists them under "Managed mode".

- **Read.** The Rust store serves each relation through its managed export, one page at a time. Failback needs the
  command's own process to own the Rust store; a remote caller is refused.
- **Write.** The old primary's writer guard stays on. Every managed write runs in one transaction as the swap run with
  the write context a coordinated writer declares, so the guard checks every row; no trigger is disabled and the session
  is never a replica. Rows the Rust engine deleted are deleted (children first), the rest are written (parents first),
  the two id sequences (`persistence_requests.sequence`, `persistence_effects.id`) move past the carried rows, and the mode
  record is written last, so a stopped copy never leaves a primary that reads as managed with half its rows.
- **Verify.** Both sides are read as Postgres text and compared per relation. A managed difference is
  [`failback_mismatch`](#failback_mismatch) with code `failback_managed_mismatch`; the mode record is compared again after
  the switch, and a difference there undoes the switch.
- **Stops.** A stop at any step is finished by running the plan and the run again; a stop after the switch is finished
  with `--resume`. A stop after the config names the old engine again and before the record says `switched` is
  finished with `--resume` too: the last check runs again, and a write that reached the Rust engine
  in between gives authority back to Rust with `failback_mismatch`. A copy that stops with an error names its Postgres code in the record and refuses
  `failback_unavailable`; the rows written before the stop stay on the fenced old primary.

A managed failback refuses `failback_unavailable` when it cannot copy safely. The reason is the first word of the message:

| Reason | Meaning |
|---|---|
| `managed_not_drained` | The Rust engine holds unfinished work: a queued or running request or effect, an effect under recovery, an unfinished worktree refresh, a binding of another host, or a locked writer administration. Finish or stop it. |
| `managed_identity_changed` | The Rust store's brain identity is not the old primary's. |
| `managed_publication_changed` | The Rust store's writer protocol floor or shared-skill publication differs from the old primary's. |
| `managed_source_identity` | A request or binding names a source whose incarnation differs on the old primary, or a source added since the swap. |
| `managed_unbounded` | A relation exports more rows than failback copies in one run. |
| `managed_export_unserved` | This build's Rust store does not serve the export, or it did not serve it. |

The plan names what a managed failback does not reproduce exactly. None of these is a refusal.

- `persistence_requests.page_id` follows the page to its id on the old primary. When the page is not live on Rust,
  failback clears the id; the plan counts these as `request_page_id_cleared`.
- A sync hold or import provenance record follows its page to the old primary's id. Failback drops provenance for a deleted page.
- `persistence_consumers` is not copied. Failback registers protocol 2 again for active worktrees of carried skill requests.
  Other `persistence_writer_protocols` rows keep their swap-time values.
  Schema migration 355 lets terminal skill-request history return when its worktree is no longer active.
  New requests and every transition to `running` still require the active registered owner on all three engines.
- A request's or effect's terminal JSON is copied as the Rust store holds it.
- `sync_wanted_markers.job_id` comes back null: the Rust store does not hold the primary's job id.
- `op_checkpoint_paths.created_at` is not exported. A row the old primary keeps keeps its value; a new row gets the
  column default.
- In nullable jsonb columns, SQL NULL and JSON `null` read the same on export. Required jsonb columns preserve JSON `null`.
- A trigger that the table owner or a superuser disables and enables again inside one transaction cannot be detected, so
  the writes made while it was off are not seen.
- Failback does not rebind a worktree to another host and does not fence the Rust store while it copies (the export
  only reads). The storage format does not change: the old primary keeps the format it had.

<a id="collation_order_differs"></a>
### Lists whose order changes: `collation_order_differs`

The Rust engine lists text keys in byte order, as PGLite does. A Postgres brain whose collation is not byte order (libc
`en_US`, or any ICU locale) lists some of them in its own order, so a few lists answer differently after the swap. This
is a named loss, never a refusal. The plan (and `--plan --json`, field `collation`) names each such list in one of
three classes: the same rows in another order, different rows in a capped list, and the sites not traced to their
output; it counts the text sorts that do not change. A C or POSIX Postgres brain and a PGLite brain get no list. When
the shadow's fingerprint probe has not recorded the source collation, the plan says so and lists every site. Repair
previews made before the swap must be run again: a preview's list order, and so its approval hash, can change.

<a id="remote-callers"></a>
### Remote callers after a swap

A brain with remote callers (access tokens, OAuth clients or remote MCP) does not swap yet (`remote_access_unserved`).
Once it can, a remote caller on a Rust brain, the brain owner included, reads through the store's own privacy policy
and sees what it sees on the old engine; the brain owner's lineage read is served (RUST_ENGINE.md row RA-1, closed). One
named loss stays: an audience of several identities (labelled-only or ordinary) is served for `readPageSnapshot` and the fact list reads, and every other store member still refuses it by name (`engine_capability_missing`, fail closed, RUST_ENGINE.md row 32e-b-5). The local CLI reads what it reads on
the old engine. The swap plan lists it under "Named loss for remote callers".

<a id="doctor-after-swap"></a>
### Doctor after a swap

The doctor report (`run_doctor`, and the brain-wide report behind it) gives the same rows on a swapped brain as on the
old engine for `sync_freshness`, `multi_source_drift`, `schema_pack_source_drift`, `contextual_retrieval_coverage`,
`abandoned_threads` and `grade_confidence_drift`: each reads through a store member, not raw SQL. One named loss stays:
`timeline_dedup_index` is a skip that names its reason ("the Rust store dedupes timeline entries by a store key, so
there is no idx_timeline_dedup to check"), because the Rust store keeps no SQL index. Other doctor rows that still read
raw SQL are open gaps of the Rust engine, listed with their owners in `internal/docs/designs/RUST_ENGINE.md`.

**Say to your agent:** *"Run doctor on my brain and tell me which rows the Rust engine skips."*

<a id="policy"></a>
## The readiness policy

Criterion 1's minimum shadow duration is a policy value, not a flag: 14 days by default (D14), or a number of days with
an expiry date, or "not required", as an approved ruling sets it. The plan prints it and its hash; the hash is part of
the plan hash, so a change needs a new plan. An expired value falls back to 14 days. A policy can also carry a dated
override: it names the ruling (words, time, place), the brains it covers (every opt-in brain, or one brain by
`brain_ref`, a digest of the brain's persistence identity) and an expiry date. The plan prints it and whether it applies
here; after the expiry the policy's own duration stands. An override never applies to a brain with managed storage,
and the check fails closed: only a brain the plan read as not managed gets it, so a managed brain (one the swap does
not refuse because this build holds managed storage and the managed-swap switch is on) always needs the full 14 days.
Today one override is listed (`c1-dec1-swap`: 2 days for every opt-in brain without managed storage until the end of
Sun 2026-12-13 PST, ruling B1). Privacy, fingerprints, topology,
platform, capabilities, recovery drills, caught-up following and the final digests are never part of a policy.

<a id="readiness"></a>
## Readiness criteria

**What opens a new evidence epoch.** Every count below belongs to one evidence epoch: the seed, the Rust addon's SHA-256,
the comparator version, the adapter version, the capability set and the readiness policy hash. A change to any of them
opens a new epoch, and every count, including the days of criterion 1, starts again from zero. The adapter version is
computed from the SHA-256 of each TS adapter file (`src/core/rust-engine/store-members/`, `store-codec.ts`, `members.ts`, `members/`, `chunk-input.ts`, `store-errors.ts` and `store.ts`)
and from the shadow rule tags (`src/shadow/rule-tags.ts`), so an upgrade that changes neither keeps the epoch. Never
reuse a rule tag: two branches that pick the same new tag for one area share an epoch. The upgrade
from the last build with a hand-typed adapter version to the first build that computes it keeps the epoch too, when
neither the adapter files nor the rule tags changed between them.

The plan reads the shadow status (`gbrain engine shadow status --json`). A missing or malformed field is `missing`,
never a pass: a count below zero or not a whole number, a read minimum of 0, a negative lag and a recall outside 0 to 1 are malformed. With no shadow running, every criterion is `missing`.

1. At least 14 days of shadowing in the epoch (a dated override can lower this: until the end of Sun 2026-12-13 PST, 2 days count
   for every opt-in brain without managed storage, and a brain with managed storage always needs 14: the opt-in swap
   opens Thu 2026-12-03, a new Rust build starts a new epoch, and the swap report prints the minimum in force and its source under this criterion, and `gbrain engine shadow status` and `gbrain engine shadow report` use the same minimum for their earliest READY date and time, in UTC, rounded up to the next minute (when rounding up would reach the override's expiry, they print the exact time to the millisecond instead, since the brain is not ready at the expiry, and name the time the override ends); when `start`
   recorded managed storage, they label a shortened date "applies only to brains without managed mode"), follower lag p99 under 60 s (a write the follower rechecks table by table counts from its commit to the reconcile pass that settles its table), three consecutive clean reconcile passes,
   the newest of which finished under 24 hours ago (`reconcile.last_clean_full_pass_at`; only a finished clean full
   pass counts, never a carried seal or a half-done pass, and a status without the field is `missing`), no unseeded gap
   rows, and a follower that is caught up. "Caught up" needs the follower's state, current lag, queue depth
   and coverage watermark in the status; a status that leaves any of them out is `missing`, never a pass, and a
   follower whose state is not `following` (a stopped follower, whose last file can still show lag 0, or one that
   needs a reseed) or with lag, a queue or an invalid watermark fails.
   The gap count criterion 1 reads is the plan's own fresh count on the primary, not the seed's number. A count that
   fails makes criterion 1 `missing` (`seed_gaps.fresh`), never a pass on the seed's number.
2. Every operation class used meets its minimum of successful read comparisons, at least 10,000 reads in total, with
   no `capability_missing` in the last 7 days.
3. Zero unresolved `rust_error` and zero unexplained `diverged` results in the last 7 days.
4. The search arms agree: trigram exactly; keyword and title exactly under the `ts_rank` ranker (or E1 and E2 at
   least equal to PGLite and Postgres under the default ranker); vector recall@10 at least 0.98 and at least the
   primary's.
5. Zero unexplained differences on at least the brain's own write bar of compared writes:
   `min(1000, max(100, window x W, K))`. The window is criterion 1's shadow minimum in force (2 days while the opt-in
   override applies, until the end of Sun 2026-12-13 PST; 14 days after). W is the brain's qualifying writes a day
   (every write criterion 5 compares: `putPage`, `deletePage`, `addLink`, `addLinksBatch`, `removeLink`,
   `refreshPageBody`, `setEmotionalWeightBatch`, `removeLinksByPagesAndSource`, `markPagesExtractedBatch`,
   `markPagesAttendanceBlocked`, `setPageEmbeddingSignature`), from the shadow's own call counts with
   sampled-out calls included, over the window (a shorter call history is scaled to a per-day rate). The plan names
   the bar, the window, how W was computed and the compared count. Below the floor of 100 the check stays closed. A
   shadow that cannot compare writes (`capability_missing`) has no evidence. A brain that can opt in (one without
   managed storage) shadows with every write compared by default (rate 1.0; `--write-sample-rate` overrides it), so on
   Postgres the bar is reachable in 2 days when its writes can be compared; each save is about 2x slower while that
   shadow runs. When start cannot read the storage mode, it also compares every write and says so in the plan; if that
   brain does use managed storage, each save is about 2x slower until `gbrain engine shadow start` runs again and reads
   the mode. A PGLite brain samples no writes (below), so it cannot pass criterion 5 yet. A brain with fewer than 50 qualifying writes a day cannot reach the floor of 100
   in the 2-day shadow of the opt-in window (it needs 8 a day in a 14-day shadow).
   When the compared writes fall short of the bar, the plan says why: `write_bar_not_reached` with the share of the
   epoch's qualifying writes that were compared, the writes that cannot be (in a transaction, `uncomparable`,
   `capability_missing`), and after how many days of shadow the bar is reached at that share; or
   `write_bar_unreachable` when none was compared. When the brain's call history counts fewer qualifying writes than
   were compared (no write-usage file yet, or one that began late), `write_bar_not_reached` says the call history is
   missing writes and gives no day estimate. The bar is never lowered and an uncompared write never counts.
   W counts the writes of the warm single-write transaction too (on Postgres, a writer claim sends most page writes
   there), with or without a write sampler. Call counts saved by an earlier gbrain could miss those writes, or the six
   compared writes after `removeLink` in the list above, and read low,
   so W reads only count lines this version marks, and the call history starts at the first marked line. K is every
   qualifying write the window's lines count, the earlier counter's lines from before the first marked line included,
   scaled to the window over the days since the first line of any kind (as the earlier counter scaled its history):
   those lines may read low, so they never feed W, but the writes they do count are known, and the bar is never below
   them (up to the cap). While the
   window still holds a line from the earlier counter written after that point (an older gbrain process still serving
   the brain), or holds only earlier lines, criterion 5 is `missing` (no evidence). An older process that writes only in
   the warm transaction leaves no line at all, so the writer evidence covers it too: when a writer whose row has no
   `write_protocol`, or one below 3, was seen writing inside the window (or less than 10 minutes before it) and not more than 10 minutes before the first
   marked line (a writer's row refreshes at most every 10 minutes, so its last writes can follow its last time seen; on
   Postgres, the trigger's session record counts as seen), criterion 5 is `missing` the same way. A writing session that
   no row of this version claimed and no older row names, or a writer trigger coverage gap, names no build, so its writes
   may be uncounted: it keeps criterion 5 `missing` while it is inside the window (a session with the 10-minute slack, a
   gap at the time it was recorded), before the first marked line too. Restart every gbrain
   process on the brain onto this version; the check opens once those lines and that time are older than the window.
   A known unexplained difference still fails criterion 5 while the bar cannot be trusted.
   **A criterion 5 pass covers the pilot page and link writes only.** For a sampled
   `putPage`, `deletePage`, `addLink`, `addLinksBatch`, `removeLink`, `refreshPageBody`, `setEmotionalWeightBatch`, `removeLinksByPagesAndSource`, `markPagesExtractedBatch`, `markPagesAttendanceBlocked` or `setPageEmbeddingSignature`, shadow mode copies the rows the write touches from
   your brain, applies the same write to a throwaway Rust store built from that copy (never the live shadow store, never
   your brain), and compares the changed pages and links. The throwaway store holds copies of page content, which may be
   private, so it lives in a `scratch/` directory in your gbrain data home beside `shadow/` (mode 0700, owned by the user
   who runs gbrain, never in a shared temp directory), for one comparison only: it is deleted when the comparison ends,
   however it ends, and a killed shadow's leftovers are swept the next time shadow mode starts. The shadow's own evidence
   files hold no page content. The comparison counts as `comparable` when the two read-backs match and `unexplained_difference` when they do not.
   The page read-back also includes `links_extracted_at`, `links_attendance_blocked_revision` and `embedding_signature`, which the typed page read does not return.
   The soft deletes (`softDeletePage`, `softDeletePages`) and `stripStaleFrontmatterKeys` are not compared: they are `capability_missing`, like the other writes in the named loss below.
   A soft-deleted page's links are left out of the read-back on both engines, so a replay that lost them would read back the same, and two of them hand their slug or id list to the
   database driver, which reads it just after the call, so no copy taken at the call can match a list the caller changes right after it.
   A write that cannot be checked (the copy could not be read or loaded, the write failed on either side, another write landed in between, it touched too many rows, a copied page is soft-deleted, the source holds
   a withdrawn or purged fact (the primary then serves a redacted body the copy does not have), the Rust store cannot keep
   a copied column, or the shadow could not record that a comparison was starting) is `uncomparable` and never counts as
   `comparable`. On a Postgres brain, which other processes can write, a data fence catches another writer: every copied row
   outside the write's own footprint must be unchanged afterwards, no link may have appeared between the copied pages that
   the write did not add (a link counts as the write's own only when its from page, to page, type, source and origin page
   all match what the write named; a link that names no origin matches only a row with no origin; the fence reads only the copied pages and the links among
   them, as the comparison does, so a copied page's link to a page the copy never held cannot fail it), and a `putPage` must
   read back the revision it returned; otherwise the sample is `uncomparable` (`moved`). The serving process's own count of writes to pages
   or links (a write nothing can describe counts too; bookkeeping writes, such as journal, effect and lease rows, do not, and neither does a journal statement the follower cannot map whose writes touch only those rows: the protocol declaration, the counter lock, the request completion, the publication's effects insert, the effect completion, the effect's transaction settings and its guard and claim-row locks; a page or link row in the same batch, or any other unmapped write, still counts) also marks a sample moved.
   A PGLite brain samples no
   writes (below), so the fence never runs there. Open gaps: another process editing the very rows the
   write changes is not seen, and would show as an unexplained difference (it can fail criterion 5, never pass it); and a
   link write that names no type, or no source, treats a link another process adds between the same two pages with any
   type or source as its own.

   **PGLite brains record no write comparisons.** A sampled write waits for one read of the rows it touches, and PGLite has a single
   connection, so a read that runs past its 2 seconds cannot be stopped there and would hold the write behind it. A PGLite brain
   therefore samples no write: it takes no pre-read, `write_comparisons` stays `capability_missing` with zero counts, and criterion 5
   stays `missing`. Postgres keeps the sampler, and stops a slow read with a server-side statement timeout of the same length.

   **Only the owner child records.** Shadow mode runs one child per gbrain process, and only the child that owns the Rust store has a
   fixed evidence epoch; a client of another process's store has none. A client child records no write comparison at all: it adds no
   evidence and can never make criterion 5 pass (it drops its sampled writes and replays nothing), and `gbrain engine
   shadow status` and the swap plan say "client shadow children record no write comparisons". The cost is fewer comparable writes,
   so criterion 5 reaches 1,000 later. Because the owner's epoch never changes during its life, an epoch change while a replay is
   running cannot count that replay's result in the new epoch.

   **How the counts are kept.** Counts live in `write-comparisons.json` in the shadow directory, per evidence epoch, and
   change only under one cross-process lock (the same lock code as the epoch manifest, where a lock whose holder died is taken over through a separate takeover file, so two processes never both enter; a takeover file a crash left behind (it blocks the takeover of a dead holder's lock), or a lock file left empty by a crash between creating it and writing it, refuses the lock until it is removed by hand, because neither can be told apart from a live one, and the tally then records nothing further: a sample it cannot record is no evidence, never a pass). Each update adds this child's
   unsaved results to what the file holds at that moment; it never writes back a copy it read earlier, so one child
   cannot erase a difference another saved, and a result whose save failed is kept and added at the next save. Before a
   replay starts, the child writes its process id into the file's in-flight list, and the replay runs only if that write
   succeeded and is flushed to disk (the file, then its directory); if it did not, the sample counts `uncomparable` (`mark_unwritten`) and nothing is replayed. A process id
   leaves the list only through its own result, or when the process is gone: a replay with no recorded result could have
   been a difference, so a dead process's mark counts `unexplained_difference`. The cost is that a hard kill of the shadow
   child during a replay fails criterion 5 for that epoch. While any mark stands, `write_comparisons.state` reads
   `capability_missing` and this criterion is `missing` (no evidence), not a pass; `gbrain engine shadow status` says how
   many replays have no result yet. Once a comparison has a verdict (`comparable` or `unexplained_difference`) and no mark stands (and no write window was lost, below), the state is `measured`, and the pass rule is unchanged. The
   sample share is the write sample rate, 0.05 unless `gbrain engine shadow start --write-sample-rate <rate>` (above 0,
   at most 1) sets another; it is separate from the read sample rate. Above about a 0.05 sample rate, bursts of writes only add `queue_full` (uncomparable) samples, because the child replays one write at a time and holds at most 256 in all (the one replaying and those waiting; also at most 16 MiB of sample text), so a burst of a few dozen writes is replayed, not shed. A sampled write that never reaches a verdict (the pipe refused it, its read-back was still running at disconnect or when shadow mode was turned off, it was still queued when the child hit its exit deadline, the command exited with it still in the pipe, or the child that got it was started while another child still owned the store) is counted `uncomparable` as `send_shed`, `readback_abandoned`, `child_exit_deadline`, `pipe_unflushed` or `no_epoch`, never dropped and never comparable (a disk that stops taking writes once the owed record is down leaves the session owed, so status reads no evidence). Turning shadow mode off (`gbrain engine shadow stop` seen by a running command, a privacy pause, or the restart budget) first waits at most 2 seconds for the sampled writes still in flight, the same wait a disconnect uses, before the child's input ends; a sampled write inside an open transaction is waited for too, and one still open at that bound is counted `readback_abandoned`, in records of at most 10,000. While that wait runs no new sample is sent, and a sample the command cannot write down is still owed. `pipe_unflushed` is a command that exited with samples its pipe never delivered (it waits up to 2 seconds for the pipe; the child counts the difference between the samples the command owed and the ones it read, so each is counted once). Only lost page and link writes count there: the owed record also states how many owed samples were page and link writes (`owed_qualifying`), and a lost sample of any other write, which would have been `capability_missing`, is counted under `capability_missing_by_family` as `pipe_unflushed_nonqualifying` instead of against the compared share. The same split applies when the next shadow child settles a gone session (`receipt_orphaned` and `receipt_orphaned_nonqualifying`), from the qualifying part already settled (`settled_qualifying`). An owed record from an older version counts every lost sample against the share; `no_epoch` is a child that could not record results because another child still owned the store (neither is a child crash). The serving process records `send_shed` and `readback_abandoned`, and a child with no epoch records `no_epoch`, in a small file beside the tally without taking the tally's lock, so a busy lock can never stall a write; the shadow child adds them to the tally, and until it has, `gbrain engine shadow status` reads them as replays with no verdict, so no evidence; a journal that cannot be read, or that ends in an unfinished line while its writer is alive, reads the same way, and an unfinished line whose writer is gone is counted once as `lost_unreadable`. Every sampled write the command hands to the child is owed first: before any sample line reaches the pipe, the command writes a small `write-owed.<session>.json` file stating everything it has accepted for that child (flushed to disk, file and directory), and the child settles each sample in its own tally save, in the same atomic write as the count it adds (a verdict, a `queue_full`, a lost count, an unreadable line each settle the samples they stand for). Status reads `measured` only when, for every session, what was owed is no more than what was settled, so a session with nothing in flight blocks nothing and a long-running brain reads `measured` between samples; a session blocks only while one of its own samples is waiting to be sent, in the pipe, queued, replaying or waiting to be saved. Status lists a session whose owed count is not settled, or whose owed file cannot be read, in `outstanding_sessions` (at most 8 names) and counts each once in `unresolved_replays`. At the end of its input the child books what the command owed and it never read as `pipe_unflushed` (the page and link writes; the rest as `pipe_unflushed_nonqualifying`), and removes the file only once the command closed it and the settled count read back from disk covers it. A session whose child is gone (it was seen to exit, its process is not running, or its file is closed or abandoned and more than 10 minutes old) is settled by the next shadow child that owns the store: what it never settled is added once (the page and link writes as `uncomparable` `receipt_orphaned`, the rest as `capability_missing` `receipt_orphaned_nonqualifying`) and the file removed (a dead owner whose replay was in flight counts that one sample twice, never fewer; a reused process number can hold a session open for up to 10 minutes). A command that is killed outright (SIGKILL), or that exits while the disk still refuses its owed record, loses the samples it had accepted but not yet handed to the pipe (they stay staged until the record is written, and none reaches the pipe before it is): outside a flush window (below) the count is too low, and no mismatch is hidden. To keep the cost of that record off every save, plain weight-1 samples share one record: the first sample of a burst writes a `write-owed` record marked as an open window (`v: 2`, `open_until`) and later samples join it, and the record that states the full count is written when the window closes (100 ms after it opened, 256 samples, a disconnect, an exit, or any sample that carries known loss) and before the window's lines reach the pipe, so a save pays about two durable writes (the file and its directory are each flushed, about four fsyncs) instead of one per turn. While the window is open the session reads unsettled, never `measured`. A kill inside a window loses a number of samples the file cannot state: the next owner books one `uncomparable` `write_window_lost` for the window, status counts it in `write_windows_lost` (the larger of the tally's `write_window_lost` count and the count of lost-window sessions, so a session with a lost window counts once however many files it has on disk) and reads no evidence for the rest of that epoch, and the swap check shows criterion 5 as `missing` (no evidence), never as a pass. The booked window leaves a blocker in a file of its own, `write-owed.window-lost-<session>.json` (the shape of a tombstone: `v: 2`, `booked_epoch`), until the epoch ends. Three writers on the owner side write it, all under the tally lock: the owner pass, the owner worker's end-of-input booking and the tally fold; the serving command never writes it. The owner pass removes a booked blocker once its epoch is over; a blocker whose window was never booked, over a session that closed normally, is dropped when the owner pass or the owner worker's end of input settles that session; every removal holds the tally lock, like every other owed-file removal. The blocker is written before the window is booked, so none of the serving command's own record writes can drop it and it never lacks its epoch; a pass of a later epoch deletes the blocker of an earlier one, and only while the epoch it began in is still the current one (a pass the epoch has moved past removes nothing, because the file may be the new epoch's), once that session's serving process is gone (while it is alive, its delayed record may still come, and the blocker keeps the samples already settled from being booked again; an older gbrain stays blocked for that long, never longer than the process lives). An older gbrain reading the same directory cannot read it, so it still reads the epoch as unresolved. Tombstones that earlier builds kept in the session's own `write-owed.<session>.json` file are read in place; nothing converts them. When builds share one shadow directory, two limits remain, both about the older build only: (1) if the owner worker dies after it saved the booking and before its cleanup, the settled marker and the blocker are both on disk until the next pass of this build, and the release before this change (424b0fa0cf) counts that as 2 lost windows, not 1 (this build counts 1, because it counts sessions, not files); (2) that older release forgets a session's settled count when it saves the tally once the session's own file is gone, so if the serving command then publishes a late record for the session and the older release's own pass books it, it books the whole record, counting samples this build already booked a second time (more lost writes, never fewer; this build keeps that count in the tally's `settled_before` and in the blocker, so it is not lost). If the fold cannot tell whether a blocker is on disk (an I/O error on reading it), it commits nothing and reads the lost lines again on the next pass, so a window never settles without its blocker; a blocker file that stays unreadable stalls that fold (the lines are still counted by status), which keeps the write check closed. In short: an older build's over-count only keeps the write check closed; it does not reset or extend shadow days, because the lost-window count is not an epoch input. One counting exception for this build: after a crash inside a write window followed by an epoch rotation, the late owed samples are booked once as uncomparable receipt_orphaned in the new epoch (base dropped them silently); the window is never booked twice; this adds to uncomparable only and does not change criterion 5's pass rule. If the marker cannot be written, that sample is refused and counted `send_shed`, and a marker that may still stand is replaced by a record of what was accepted within about 100 ms. If closing a window fails part-way, the command keeps the lines staged, retries the close, takes no further sampled write until a close is durable and counts each one it refuses as `send_shed` (a failed close is a failed owed write like any other: the exact record is kept and the pending marker below is left until the disk takes it, so status reads no evidence meanwhile); a sampled write the sampler cannot journal is owed to the record at once. After an upgrade, a command killed inside a window can leave a marker that an older gbrain does not read; that older gbrain reads the session as unsettled until a newer shadow child settles it. A child whose epoch is no longer the current one, and a client child, cannot write the tally: they write their results as lost lines that name the session (`epoch_retired`, `no_epoch`), at most every 2 seconds, for the owner to fold in. Each such line marks a page or link write it settles (`q: 1`), so the owner adds it to `settled_qualifying` and books the rest of an ended session by kind (`receipt_orphaned_nonqualifying` for the part that was not page and link writes); lines an older version wrote carry no mark and are counted the old, stricter way. A write sample line that reached the child cut short is split the same way: its page and link writes count `uncomparable` `line_unreadable`, the rest `capability_missing` `line_unreadable_nonqualifying`. A child whose saves keep failing for 60 seconds while it holds results it could not save exits, and the next owner books them. Lost lines that name no session (an older version wrote them) and `write_samples_unrecorded` fault lines an older version wrote read as no evidence for the epoch (`legacy_lines`, `unrecorded_sample_faults`); `write-sent.*` receipts an older version left are still read and settled as before. The swap check waits up to 60 seconds for a moment when every sample is settled (it takes the first such read) and otherwise refuses criterion 5 with `brain busy: no 60 s lull with all samples settled; retry when idle`: the child keeps up only below ~19 samples/s on this VM, so a brain that writes faster than the child replays has no such moment, and a long sync-import (once sync-import writes are compared) holds the check closed until it finishes. Every sampled write of another family is counted
   `capability_missing`, by family, never compared, so `gbrain engine shadow status` and the swap plan name the families sampled so far, which stay unchecked.
   **Write comparison on a Postgres brain: capture, not hold.** On Postgres the shadow never reads before a write and never holds one of its statements, inside or outside a transaction, so shadow mode never changes the order of saves. `gbrain engine shadow start --yes` installs the write capture ([ENGINES.md](../ENGINES.md), Write capture): statement-level triggers on the page and link tables copy each changed row's old picture, and its writer's transaction id, into a side table. A sampled write takes the capture reader's latest mark (read every 250 ms) and runs at once; after it commits, the reader names the transaction that made it from the captured rows and builds the before and after pictures from them. A write inside a transaction (`put_page`, the page write of an import or sync, the `links` effect, the warm single-write lane) is compared the same way after its transaction commits, and nothing is added inside the caller's transaction. What stays `uncomparable`, by reason: `moved` (another transaction committed a change to the same rows after the mark), `capture_unowned` (a root write that returns nothing that names its transaction: `deletePage`, `addLink`, `refreshPageBody`, `setPageEmbeddingSignature`, and a lone `addLink` in a transaction), `capture_ambiguous` (more than one transaction could be it, for example another write to the same page less than one 250 ms tick before the call), `in_transaction_prior_write` / `in_transaction_later_write` / `in_transaction_same_page` / `in_transaction_other_write` (the transaction wrote the same rows more than once, so a `put_page` and its `links` effect in one transaction do not compare), `in_transaction_busy` (a nested transaction was open), `rolled_back`, `zero_effect` (a write that changed no row, an empty link batch included), `capture_gap` (the transaction passed the capture's budget of 32 captured statements; it is never failed), `capture_off` (a trigger was off at some time in the window), `capture_unavailable` (the capture is not installed: the role could not install it), `capture_unbounded`, `capture_deadline` and `capture_expired` (the reader was gone, late, or the side table had already dropped the rows). None of these counts toward the write bar. A count write (`setEmotionalWeightBatch`, `markPagesExtractedBatch` and the like) is compared without its count-equality check. So a one-shot `gbrain put` is never compared: it writes the page and its links in one transaction (measured: 0 of 10 one-shot CLI samples compared; `putPage` 6 of them `in_transaction_later_write`). A `put_page` through a long-lived `gbrain serve` (MCP) saves the page alone and adds its links in a later `links` effect, and both compare (measured: `putPage` 48 of 48 compared, 0 differ; the `links` effect 46 of 46). A transaction with more than 32 captured statements makes every sample in it `capture_gap`. Measured at sample rate 1.0 on a clean brain: 10.3% of samples were `capture_unowned` and 75% of the writes inside a transaction were compared. Three checks the PGLite hold makes are not made on Postgres (the chunk-seal lowering of a root `refreshPageBody`, the origin and footprint of a root `deletePage`, and the soft-delete race of `setPageEmbeddingSignature`), `target_absent` cannot happen there, and a competing transaction gives `capture_ambiguous`, not `moved`. Writes compared before this capture are not affected: no verdict of a sample that matched or differed changes, and the comparator's frozen policy hash is unchanged. The costs are named in [ENGINES.md](../ENGINES.md) (Write capture): every writer runs the triggers while shadow mode is on, an update copies the whole old row (+0.4 ms per save at a 4 KiB body, +2.5 ms at 100 KiB, +21 ms at 1 MiB, measured on a local PostgreSQL 17), each serving process holds one more connection, and the side table can grow to about 11 minutes of peak writes.
   **On PGLite (sampled only in tests) the hold still applies.** A sampled write outside a transaction runs at its call; its own statements wait (at most 2 seconds) for one small read of the rows it
   touches; if that read is slow, they go out untouched. A statement another caller sends meanwhile is never held behind it: it goes out at once. A sampled write inside a transaction there is counted `uncomparable` (`in_transaction`) at its call and runs exactly as with sampling off. A transaction that rolls back is counted the same way. A write of a family the pilot does not compare is still counted `capability_missing` by family.
   The shadow never copies or re-reads a caller's values: it reads a write's arguments once, as plain data (a getter is never run), and a write whose arguments hold anything else (a getter, a Proxy, a function, a class instance, a builder) is `uncomparable` (`unreadable_args`) and runs as given. A sampled write whose statements reached the database by a path the hold does not see (it settled before its preimage was read) is `uncomparable` (`hold_bypassed`), never compared against a preimage read after it wrote. The residual: a held statement's parameter values are serialized when it is sent, so a caller that changes a passed object while its own sampled write's statements wait (at most 2 seconds) changes what is sent. `putPage`
   reads part of its arguments after its own first step even with sampling off (its page-key lock): it runs with the caller's own arguments, so it writes what it would write without the
   shadow, and a sample whose arguments changed before the write returned is `uncomparable` (`args_changed`). The read-back after a write reads in one snapshot (REPEATABLE READ) on Postgres.
   The follower reads the rows a write will change first only outside a transaction ([ENGINES.md](../ENGINES.md), Follow); inside one it reads nothing first.
   A sampled write outside a transaction is also `uncomparable` when it carries an option the Rust store does not take (`unknown_option`: only `sourceId`,
   `allowEmptyOverwrite`, `expectedRevision`, `force`, `inline` and `contextualRetrieval` are carried).
   **Limits, named plainly.** (1) On PGLite, a sync import, a `put_page`, the `links` effect and the warm single-write lane write inside a transaction, so their page and link writes count only as `in_transaction`; on Postgres they compare after the commit unless one of the reasons above applies. (2) On Postgres, every writer records its captures through an insert-only row-level security policy, which also lets any role with INSERT forge capture rows, and a writer can set its own `gbrain.shadow_capture_n` to skip its capture (both named, not fixed); while a role can write a captured table but cannot record a gap, every sample is `capture_uncovered`; past 256 held samples or 64 MiB a sample is `capture_queue_full`, and a failed reservation is booked lost (`unreserved`); a trigger turned off and on again between two reads is seen by its catalog row, and only a superuser's direct catalog edit, or the microseconds between the catalog read and the snapshot, escape. (3) At the root, a write by another process to the very rows the write changes, between the commit and the read-back, that leaves the page revision alone (a contextual-retrieval stamp, for example) is not seen; this process's own writes are seen by its write count. **Chunks, tags, aliases, timeline entries and takes are not compared**, so a criterion 5 pass still covers the pilot page and link writes only.
   Criterion 5 covers the pilot page and link writes (putPage, deletePage, addLink, addLinksBatch, removeLink, refreshPageBody, setEmotionalWeightBatch, removeLinksByPagesAndSource, markPagesExtractedBatch, markPagesAttendanceBlocked, setPageEmbeddingSignature) only (#10350, #10360, #10382, #10390). These write types are not compared and get named lines in the swap report: chunks, tags, aliases, timeline entries, takes, facts, fact withdrawals, open loops, sources, owner-only marks and the decide store.

   The swap report prints one line under criterion 5 for each of those types: `chunks: sampled 3 (content_chunks 3)`, or `chunks: not sampled` when the shadow sampled none. A type reads the `capability_missing_by_family` keys named for it: chunks `content_chunks`; tags `tags`; aliases `page_aliases`; timeline entries `timeline_entries`; takes `takes`; facts `facts`; fact withdrawals `fact_withdrawals` (forget's raw insert; the withdrawals a slug change moves are counted under `pages:updateSlug`, a page write); open loops `open_loops`; sources `sources`; owner-only marks `owner_only_marks`; the decide store the eight keys `decide_state`, `decide_spend`, `decision_receipts`, `decide_calibrations`, `decide_proposals`, `decide_review_proposals`, `decide_review_queue` and `decide_sweep_deferred`, summed, with the count of each key that was sampled in parentheses. A raw SQL statement and a typed member outside the write map are counted under the first table they write, without its schema, so a raw timeline, takes or sources write lands on that type's line; a quoted table spelled like a report key (with a `:`, or `raw_sql`) is counted under `other`. Three more lines read the rest the same way: `side tables` (`wanted_links`, `link_transitions`, `page_retrievals`, `mention_index_status`, `page_mention_state`, `memory_proposals`), `process bookkeeping` (`persistence_effects`, `persistence_requests`, `persistence_counters`, `persistence_consumers`, `op_checkpoints`, `op_checkpoint_paths`, `sync_notifier_leases`, `sync_notifier_sources`, `sync_wanted_markers`, `session_context_state`, `write_gate_receipts`) and `no row written` (every `no_row:<member>` key: a typed member that only sets transaction settings or takes locks, such as `declarePersistence`; a raw `LOCK TABLE` or `SET LOCAL` writes no row and is not sampled at all). One more line, `other write families sampled: <key n, ...>`, lists every other sampled key (or `none`), so no sampled count is hidden. The next line says `named, not verified`: every count on these lines is a sampled write that was not compared, and none counts toward the comparable count or the write bar. In `--json` the same lines are `lines` on the criterion 5 row; `detail` and every other field are unchanged. The tally keeps at most 128 keys for families no line above names and files the rest under `other`; a key a line above can name (each named type's keys, the side tables, the bookkeeping tables, `raw_sql`, the lost-line reasons, and each `no_row:`, `unmapped:`, `pages:` or `links:` key of a member the shadow samples) always keeps its own key, so its line never reads `not sampled` and the key never folds into `other` for writes that were sampled. Only tables no line names fold.

   The last two lines are criterion 5's named losses, and they read the same here. Named loss: only putPage, deletePage, addLink, addLinksBatch, removeLink, refreshPageBody, setEmotionalWeightBatch, removeLinksByPagesAndSource, markPagesExtractedBatch, markPagesAttendanceBlocked and setPageEmbeddingSignature are compared, so these other page and link writes are counted capability_missing and are not compared: pages:deletePages, pages:softDeletePage, pages:softDeletePages, pages:restorePage, pages:purgeDeletedPages, pages:updateSlug, pages:refreshPageOrigin, pages:updatePageContextualRetrievalState, pages:stripStaleFrontmatterKeys, pages:setChunkerVersion, pages:writeTextProjectionSeal, pages:sealImportedPage, pages:revertToVersion, pages:invalidateWithdrawnPages, pages:createSegmentedPageShell, pages:sealSegmentedPage, pages:flipBodyGeneration, links:replaceDerivedLinks, links:replaceDerivedLinksBatch. A write that touches several tables is counted under its first table only, so the side effects of deletePages, purgeDeletedPages and updateSlug (aliases, open loops, owner-only marks, fact withdrawals) land under pages:* keys, and a type's line above reads only the writes whose first table it is.

   Named loss: raw SQL statements and typed members outside the write map are counted under the first table they write, named, not verified: timeline_entries, takes, fact_withdrawals and sources (their lines above); the side tables wanted_links, link_transitions, page_retrievals, mention_index_status, page_mention_state and memory_proposals; the process bookkeeping tables persistence_effects, persistence_requests, persistence_counters, persistence_consumers, op_checkpoints, op_checkpoint_paths, sync_notifier_leases, sync_notifier_sources, sync_wanted_markers, session_context_state and write_gate_receipts; and a typed member that only sets transaction settings or takes locks, under no_row: and its name (no_row:declarePersistence); a raw statement that writes no row is not sampled. A raw statement the parser cannot read stays raw_sql, and a typed member with no known statements is counted under unmapped: and its name.

   Named loss: on a Rust brain that another process holds open (a running gbrain serve or any open engine), a gbrain put, add_tag, remove_tag or import from a second process runs in the process that holds the brain and answers as PGLite does, unless a setting that write reads (the schema pack of the target source, the content checks, the chunk or fence cap, the content classifier) differs between the two processes: then it refuses engine_capability_missing (reason owner_settings) and nothing is written; every other journaled save from a second process (remember, forget, timeline and take writes, delete, restore, append, edit, put_pages, capture, revert) refuses engine_capability_missing (reason transactions) at write admission, because a transaction does not cross the owner socket, and no page is written; add_link and remove_link refuse with reason owner_link_writes. Writes from the process that holds the brain are unaffected.

   Named loss: on a Rust brain a write whose process died after it claimed the write and before it committed holds later writes to sources with no owner for its publication lease (365 s by default), because abandoned claims are released at once on PGLite only and dead owners are detected on Postgres only; meanwhile each put ends write_pending (exit 10), and the first write after the lease ends replays the dead write, then the queued ones. Nothing is lost.

   Named loss: embedding vectors on a Rust brain install only into a plain float vector column; half-precision columns are refused (engine_capability_missing) instead of stored, so such a page stays unembedded. As on the other chunk writes, a batch with a vector of another width than the configured embedding_dimensions (1536 when unset), or with a value too large for a 32-bit float, is refused whole (invalid_argument) and nothing in it is stored.

   Named loss: on a Rust brain, every page read (get_page) checks for sync holds by listing every source, reading the state of each one, one after another, and reading every sync-hold record in the brain before it keeps the ones for that page, so one read costs one store call for the source list, one per source, plus one scan of all hold records.

   Named loss: on a Rust brain that holds a page stored under a slug with capitals, deleted or not (a seeded or migrated brain; gbrain put stores slugs in lowercase), a page read by that exact spelling refuses engine_capability_missing, even when a live page with the lowercase slug exists; read the page by its lowercase slug. A read by a name that matches neither of two stored spellings of one page exactly, one of them with capitals, refuses the same way, because the Rust store cannot open the capital spelling to tell whether the name is ambiguous; PGLite and Postgres refuse that read as `ambiguous_slug`. Read by the lowercase spelling.

   **A pending marker.** If the command cannot make a session's owed record durable (a full disk, an I/O error), it keeps the exact record in memory, retries it (every 0.1 s at first, slowing to every 5 s) until the disk takes it, whatever the worker does, and at once leaves a marker, `write-pending.<session>.json`, in the shadow state directory (a hard link to a file that is already there, its directory entry flushed). While a marker exists `gbrain engine shadow status` reads no evidence (`pending_markers` names the path, and the swap check's criterion 5 says so with the step below); the marker stops orphan booking, settled-credit pruning and the removal of that session's owed file (samples already delivered are still settled as usual, and status stays blocked), and every removal of an owed file re-reads the record and the marker under the tally lock first. Publishing the record and removing the marker both take the tally lock, and the command removes the marker itself only once the full record is on disk (not necessarily in the same lock hold), and the next shadow worker books what the record says was never settled as `uncomparable` (`receipt_orphaned`, or capability_missing `receipt_orphaned_nonqualifying` for the part that was not page and link writes, by the record's `owed_qualifying`: a kept record states it like a written one). A sample refused while no worker runs, whose count could not be written either, is kept the same way once an evidence epoch exists (its kind is not known, so each counts as a page and link write); before that, the failed refusal count rides on the next accepted line. A running command clears its own marker, so the operator step is only for a marker left behind by a command that died while it held one: nothing clears that automatically, because no one knows how many samples it still held. **Operator step:** confirm the disk is healthy, then delete the file `write-pending.<session>.json` (in the shadow state directory, the path status prints), then restart shadow. On a managed or owner-operated brain, this step goes through Capy Workflow Improver, never to the brain's owner by hand. Named limits: the hard-link call itself can fail (the record is still kept and retried, but status cannot see it until the disk takes it), and a command killed before its first failed write loses what it had not yet written down (outside a flush window, as above; a kill inside one is booked as a lost window). A write the command makes with no live worker, after the worker exited, or for a session whose record is already kept takes the same lock; a write that cannot get it counts as a failed write (kept and retried), and a write made while a worker runs, in steady state, stays unlocked. Until this fix is in a brain's build, the opt-in swap write check stays closed for any brain whose status path is not covered by a landed fix.
6. Zero `privacy_diverged` events (the field is absent, not zero, while any privacy check of the last 7 days is unsettled, so criterion 6 has no evidence until it settles). A private read whose privacy check could not judge every row is `inconclusive` (`privacy_check_incomplete`), never `stale` or `diff`, and counts as unsettled unless its rerun matches. The one exception is a read taken while a relation is dirty, a ranked read whose rows only changed order (`order_diff` on `searchVector`, `searchTakes` or `searchTakesVector`) included: it is `stale` with reason `relation_dirty`, gets no rerun, is never counted as compared or as an unexplained difference, and also leaves the privacy check unsettled.
   The page, link, timeline and keyword-count reads (`getPage`, `listPages`, `getLinks`, `getBacklinks`, `getTimeline`,
   `countKeywordPages`) are compared under `excludePrivate`; a build before that wrote them `capability_missing`, which
   kept this check unsettled. That build also moves the shadow adapter version, so it opens a new evidence epoch: the
   old `capability_missing` rows drop out, and so does everything else the old epoch counted. The days of criterion 1,
   the 10,000 reads and the 100 per operation of criterion 2 start again from zero in the new epoch. Restart every
   gbrain process after upgrading, or shadow counts restart. `get_links` and `get_backlinks` from the tool surface pass
   a page and temporal policy the Rust store does not serve yet, so their remote rows stay `capability_missing`.
   Some private reads still refuse by name: `getTimeline` with `suppressFlagged` (`suppress_flagged_unseeded`), or on
   a brain that holds owner-only data (`owner_only_lineage`), and `getPage` on a page with a withdrawal or a source `*`
   purge (`withdrawal_overlay`). On a brain with an owner-only source, `get_timeline` stays `capability_missing` until
   the lineage port. A caller record on a restricted brain (one with members, a folder rule or pending folder coverage, or a page that names readers) refuses
   every one of these reads (`folder_rules_unseeded`), as the shadow seed copies no folder rules, so MCP reads on such
   a brain stay uncompared. A global owner-only mark refuses them under the lineage form (`owner_only_closed`), and a
   caller with a private-readable grant refuses `getPage` and `listPages` (`private_grant`). A store seeded before
   this build has no record of the owner-only global marks and held flag the seed dropped, and these reads refuse until you reseed it. This build also moves the shadow adapter version, so it opens a new evidence epoch and counts start again from zero. Status counts each refusal under `reads.uncomparable_by_reason` (`<capability>:<name>`, or the
   capability alone), and criterion 2 prints the counts beside `capability_missing_7d`. A read with no remote policy
   (callerless, or a local `--as` record) records the schema version it was rendered under, so the shadow child and the
   serving process's own checks render the same owner-only form.
7. Zero fingerprint mismatches, a passed fingerprint probe and a passed allocator verification, over at least one fingerprinted fact row. Zero mismatches over zero checked rows proves nothing, so while `fingerprints.checked_rows` is 0 (for example after a follower was killed before it wrote its counts, or when the epoch's fact writes were rechecked only table by table) the criterion is `missing` (no evidence) until a fact row is fingerprinted. A mismatch or a failed probe still fails it. The reconcile pass that repairs rows written table by table fingerprints each one before it rewrites it (a failed check leaves the rows for the next pass), so the next pass after such writes gives the criterion its evidence when a written fact row is still there (a deleted row leaves nothing to fingerprint, and the criterion stays `missing`).
8. Speed: paired bench samples. **Reported, not gating.** D23 (the maintainer's C1 ruling of 2026-11-19) makes the
   speed bar gate only turning Rust on by default, not this opt-in swap. The plan shows the numbers and any loss. The
   numbers come from an engine-bench speed receipt that you load with `gbrain engine shadow bench --import
   <receipt.json>`; they describe a benchmark corpus, not your brain. Until one is imported the row says "not measured
   yet", and when every open row is a gap in the evidence it says "Rust not shown to be no worse (rows not measured)"
   instead of "Rust slower".
9. Zero panics and zero child faults in the shadow. A child fault is a child that exited or failed to start, and a `ledger_append_failed` fault: a batch of comparison results the child could not write to its ledger, so a difference in it may be lost. It stays on record for the epoch even after the disk recovers.
10. A passed backup and restore drill on the shadow store, and eval gates E1 to E3 in the release. Run both from
    the shadow's host with `gbrain engine shadow drill`: the drill copies the shadow's own store at one moment while
    the shadow keeps following, checks the copy, opens it once, runs a keyword search on it and deletes it (a store
    over 8 GiB needs the separate physical-copy proof); `--evals` downloads the final eval file pinned to the release
    the shadow's evidence started on. `gbrain engine shadow status` and the swap read only what those commands kept
    (they never fetch), so a drill from an earlier evidence epoch, a drill whose scratch copy was not seen deleted or whose pending marker is still there, a
    file for another platform or another build, and a provisional or unfinished eval file all stay NOT READY; the swap
    prints the reason and `status --json` carries it under `drills`. The drill refuses (`addon_mismatch`) when the
    addon it loads is not the one the evidence started on. A copy that has pages passes only after a keyword search ran on it; while the copy's keyword index is complete
    that search must get a hit (`no_probe_term` otherwise). What each half checks and keeps:
    [engine-shadow-drill](engine-shadow-drill.md). **Say to your agent:** *"Run the shadow restore drill and
    fetch the eval gates."*
11. Eligibility: exactly one observed writer host in the last 7 days with no unknown write path (zero observed hosts
    is no evidence, `writer_coverage_unknown`, never "one host"), a personal brain (not a mounted team brain), and a
    shadow host on a preview target. An observed writer since the current evidence epoch began (less the 10 minute refresh slack; the 7-day window does not cut it off, however long the epoch runs; an epoch manifest that is there and cannot be read counts as an unknown write path too, while no manifest at all means no epoch yet)
    whose row has no `write_protocol`, or one below 2, was written by an older build that keeps no
    per-session record of write samples, so its lost samples cannot be shown to be recorded: it counts as an unknown
    write path (`legacy_write_writers`). The column is added by an additive migration (nullable, no default, no
    backfill); a brain where it has not run yet cannot read the evidence, so the swap refuses until it has.

<a id="refusals"></a>
## Refusals: `engine_swap_refused`

Every refusal leaves the current engine in charge and writes nothing. The `reason` field names the row.

<a id="managed_storage"></a>
### `managed_storage`

The brain uses managed storage (`persistence_brain.enabled` is true, or a writer claims a source through
`persistence_source_bindings` while it is false), and either the build's Rust engine does not serve
managed mode or the managed-swap switch (config `engine.swap.managed`, or `GBRAIN_SWAP_MANAGED=1`) is off, or the build's
Rust store does not carry every managed-mode table (its managed carry plan). The switch is off by default. This is checked before the refresh journal and before
any readiness criterion, and again after the wait for a settled shadow status, so managed storage turned on during that
wait still refuses (or, where a managed brain may swap, makes the plan read the brain as managed). A claimed source counts as managed,
and the refusal names the claimed sources. Needs the user's decision: keep the brain on its current engine, with managed
storage on, or turn the switch on and swap with the managed carry. Do not turn managed storage off to swap: an unmanaged
swap does not carry the deletion review holds managed storage keeps, so retention could then delete a page that waits for
review. A persistence state that is missing or malformed refuses with
`storage_error` instead; it never reads as unmanaged.

The same switch decides [failback](#failback-managed) of a managed brain: with it off, the plan and the run refuse `managed_storage` at stage `failback` ("Failback is refused") and nothing is read from the Rust store or written to the old engine.

`GBRAIN_SWAP_MANAGED` wins whenever it is set, and an empty value reads as off. `gbrain config get engine.swap.managed`
shows only the stored value, so the refusal's `detail` names which of the two decided. A `.env` file in the working
directory cannot set `GBRAIN_SWAP_MANAGED`: when it assigns the switch, the command forces it to `0` (with a warning),
so neither the file nor a stored `true` turns it on. Export it in the shell, from a directory whose `.env` does not set it.

The run checks first when it starts, before it writes the recovery checkpoint: a brain that is managed then, and that
the run cannot carry, is refused with no checkpoint written, so a refused run never leaves a checkpoint file behind.
The run checks again at the write fence, because a brain can turn managed between the plan and the run. A run whose
approved plan read the brain as unmanaged is refused if the brain is managed by then, even with the switch on: the plan
the user approved named no managed-mode losses. The run asks the build's Rust store once for its managed carry plan; a
store whose plan does not carry every managed-mode table refuses a managed brain even with the switch on. Inside the fence it re-reads managed
mode under the fence's table locks with a shared row lock, so a Postgres primary whose transactions default to
`REPEATABLE READ` refuses a change that committed while the fence waited instead of reading the older value. A brain that
turned managed there is refused and the fence is rolled back. Either way the run stops before anything is copied or
switched, keeps its recovery checkpoint and leaves the brain on its current engine, which still takes writes; the next
attempt of the same run drains again. A run resumed with the fence already up (`fenced` or `verified`) checks again
before the final verification and before the switch; a managed brain is refused there and the fence stays up. The fence
also refuses the write that would turn managed storage off, so that run can finish only on a build whose swap carries the
managed-mode tables with the switch on; until then the brain keeps its current engine and its recovery checkpoint. The fence step reads
the fence first: a run whose fence already committed (a stop after the fence and before the record moved on) is checked
as a run with the fence up, never as one stopped before it. The custody row and the fence commit together, so a refusal
inside the fence leaves no run owning the primary.

A run approved before the brain used managed storage (its record says `managed` false, or has no `managed` field
because an older build wrote it) is not approved for a managed brain. Its `--resume` asks the user to read the managed
plan and its known losses (`gbrain engine swap --to rust --plan`) and approve that plan for the run with
`gbrain engine swap --to rust --resume --expect <hash>`. The record then says `managed` and stores the approved plan
hash and a digest of its known losses, and every managed check of the run still applies (the switch, and a managed
carry plan that carries every managed-mode table). This is the way out for a run that stopped with the fence up on an older build.
The approval is written only after the resume's pre-run plan checks pass: a `--resume --expect` those checks refuse
leaves the run unapproved. A check the run itself makes later (for example, that the build's managed carry plan carries
every managed-mode table) can still refuse after the approval is written; the run then stays approved and stopped. A later
bare `--resume` accepts the approval only while the digest of the managed losses matches; when the losses changed, it
asks for approval of the current plan again. A managed record without that digest (an earlier build) is accepted only
when its plan hash is the current plan's; when the hash changed, the refusal says so and does not claim the losses
changed. `--status` shows the plan the run was approved for.

A `--resume` of a run whose brain is now managed is refused the same way. The refusal names the run and its recorded
state, and says whether the write fence is up now (it reads the fence, not the record, because the fence commits before
the record moves on). A fence that is up on only some tables is named as such: those tables still refuse writes, so the
refusal treats it as up. With the fence down the brain keeps its current engine and takes writes: leave it, or resume
on a build whose swap copies the managed-mode tables. Turning managed storage off is not a way out, for the deletion
review holds above. With the fence up, the build that copies the managed-mode tables is the only way to finish the run. `gbrain engine swap --status --json` shows the recorded run.

<a id="refresh_unsettled"></a>
### `refresh_unsettled`

A worktree refresh (`gbrain sources refresh`) is draining, fenced, merged, syncing or `recovery_required`. The Rust
engine does not resume a refresh, so a carried row would fence its sources for good. This is checked before any
readiness criterion. Fix: `gbrain sources refresh <source> --resume` for each listed source (abandoning one with
`--abandon` needs the user), then read the plan again. Retry once per refresh.

<a id="evidence_epoch_changed"></a>
### `evidence_epoch_changed`

A new shadow evidence epoch opened while the plan was read. The plan reads the shadow status, checks the storage mode
again, then reads the epoch id from the shadow's epoch file: the status is a file and the storage mode is a database
row, so no single snapshot covers both. That last read is synchronous, so the plan awaits nothing between the check
and the verdict. Another process is not locked out. Another Postgres session can turn on managed storage between
the final storage-mode check and the verdict, and the plan does not see it (a known gap, recorded as a ruled note on
this release). A follow-up due Dec 4, 2026 closes it with a lock shared with storage activation. A different epoch id means the evidence the plan read no longer counts, so the plan refuses
instead of judging the old epoch. Retryable: read the plan again right away, up to 3 times; if the epoch keeps
changing, report it. Nothing was written.

<a id="no_shadow"></a>
### `no_shadow`

No shadow runs for this brain, so there is no readiness evidence: `gbrain engine shadow status` has no shadow
directory for it. Needs the user's decision to run one: `gbrain engine shadow seed` first (it copies the brain into
the Rust store and refuses while shadow mode is on), then `gbrain engine shadow start` (it shows a plan and needs
`--yes --expect <hash>`). Read the plan again after the shadow has run for the readiness window. There is no override.

<a id="not_ready"></a>
### `not_ready`

A readiness criterion fails or has no evidence; the plan lists each one. Keep the shadow running and read the plan
again when the report changes. Never retried on a timer, and there is no override.

<a id="multiple_writer_hosts"></a>
### `multiple_writer_hosts`

Writers on more than one machine in the last 7 days (the plan needs exactly one observed writer host). Such a brain stays on Postgres until the Rust server phase
passes the D17 bar (D19). Needs the user's topology decision.

<a id="writer_coverage_unknown"></a>
### `writer_coverage_unknown`

A write path has no writer observation, no writer host was observed at all, or no 7-day observation window exists yet.
Also: a writer of an older build (no `write_protocol`, or below 2) was observed since the evidence epoch began.
Needs every writer on a build that records observations and keeps the per-session write-sample record, then 7 days. A row of an older build stays disqualifying for the rest of its evidence epoch, however long ago it last wrote (the 7 days do not age it out); only a new evidence epoch, which restarts the shadow days, clears it.

<a id="team_brain"></a>
### `team_brain`

A mounted team brain, whether it was selected with `--brain`, `GBRAIN_BRAIN_ID` or a `.gbrain-mount` file, or the
shadow status reports one. The plan checks the selection before it opens anything, and never opens the mount in place
of your own brain. The preview swaps personal brains only. Not retried; ask whether you meant your own brain
(`gbrain --brain host engine swap --to rust --plan`).

<a id="follower_behind"></a>
### `follower_behind`

The shadow follower has lag, a queue, or an invalid coverage watermark, or its state is not `following`. Wait, up to 3
times 60 s apart, reading the shadow status; then report. A follower in state `stopped`, `needs_reseed` or `not_seeded`
does not catch up by waiting: criterion 1 names the state. `stopped` means shadow mode is off or no live shadow child
wrote the follower file in the last minute; `not_seeded` needs `gbrain engine shadow seed` (see [`no_shadow`](#no_shadow));
for `needs_reseed`, `gbrain engine shadow status` prints the reseed steps.

When criterion 1's other checks pass, its detail names why the watermark is invalid and the last seal decision, as
`engine shadow status` does (`coverage watermark: invalid (<reason>)`, `seal: <outcome> (<reason>)`). A short serving session that wrote to
the brain after its last full reconcile pass leaves `seal: not_sealed (writes_since_verified)`, its own writes included,
unless a writer the hooks recorded, other than the session's own proven connections, is still connected at the close:
that refuses first, as `not_sealed (other_writer_live)`.
One that closed with no verified point leaves `not_sealed (no_verified_mark)`: no full pass restored the watermark, no
carried seal was committed, and no resumable full pass in progress or stopped at close retains readable starting
counters. Either way the
next session starts invalid and needs a full pass of its own. A session that closes during a full pass whose starting
counters were read can still seal, but that seal carries the invalid watermark and the pass's obligation: the next
session takes it over, still starts invalid, and continues the pass. A brain served only by short writing sessions
therefore reaches valid only after a session completes a full pass, so waiting does not help. Keep one serving session open until a full pass finishes (status shows the
watermark valid), or stop the serving processes and run `gbrain engine shadow reconcile`, then plan again.
Before any shadowed process exits, it repairs the tables its writes left marked dirty in the Rust store, for at most 2
seconds (`DRAIN_AT_CLOSE_MS`). So a short `gbrain sync` or `gbrain extract` leaves no stale Rust rows for later reads
to trip on, and the next full pass finds nothing to repair and can count as clean. This does not make the watermark
valid or let the close seal: those still need a full pass.
A read that differs from the main engine while a table the follower marked dirty is still unrepaired is `stale` with
reason `relation_dirty`: the Rust store is known to be behind there, so the read counts neither as a match nor against
check 3, and it is not counted as compared. The mark is per process, not per table the read touched, so while any table
is dirty every differing exact read in that process is set aside this way; a read that matches still counts as a match.
A ranked read whose rows only changed order (`order_diff` on `searchVector`, `searchTakes` or `searchTakesVector`) is not
set aside and stays `order_diff`, except on a read made under `excludePrivate` whose privacy check could not judge every
extra Rust row: that read is `stale` with reason `relation_dirty` too.
On a read made under `excludePrivate`, such a row also leaves the privacy question open, so check 6 waits as for any
unsettled privacy check. The shadow child writes such a row to the ledger at once. If that write fails, it keeps up to
1,000 of these rows in memory (the oldest are dropped past that) and retries them on its flush timer, one day file at a
time; any other row of a failed write is lost, as before. A read whose options also hold a key that looks like an
internal codec tag (for example `$date`) is still marked private, so its open privacy check is not lost.
A read that starts while the same process still holds a committed write it has not yet handed to the Rust copy is
marked as behind, and a difference on it is `stale` (no reason), the same as other measured lag.

The `config` table's counter is not counted by that check, because every session writes its own notes there; the
counters of `persistence_consumers`, `sync_notifier_leases`, `engine_writer_sessions` and `engine_writer_observations`
are not counted either. `config` also holds real settings, so the seal compares every `config` row of the brain with the
copy's, in a snapshot opened after the check's writer-activity read (so a settings writer that commits and disconnects
while the check runs is still seen), and any difference refuses: `seal: not_sealed (config_differs)` from a close, `seal: refused (config_differs)` from
the next start's confirmation. At a close, that refusal and `config_unreadable` (below) also mark the coverage watermark invalid under their own reason. The swap
report reads it as: "The shadow copy's settings differ from the brain's, so the copy cannot seal." The comparison is of
digests, not of raw stored values, and the copy answers twice: the rows it was told (SHA-256 over each key and its
values, the reconciler's contract) and the settings its store actually holds, so a setting the store lost, changed or
never applied refuses too, and a setting named `__proto__` counts like any other. The store's own schema version is not
compared there, and `trust.backfill_completed_at` and `write_gate.scan_baseline`, which every new store writes itself,
are excused only when the brain lacks them. It fails closed: a settings write the copy has not applied yet refuses a carried seal and costs one full pass (the
confirmation first waits up to 2 s for the follower and reads again before it refuses a config difference), and a child that does not answer refuses as `read_failed`. The copy lists its settings, reads them, and lists them again; a
store that cannot list them, a settings read or config digest the store rejects, or a list that moved in between, refuses as `config_unreadable` (not `read_failed`). The seal's commit carries the settings digest its last check
compared, and the copy reads its settings once more before it takes the commit: a setting that moved in between
refuses the commit (`config_changed`; so does a copy that cannot read them then), and the seal is dropped with the
session's own full obligation kept. After a commit the copy took, the serving process compares every brain setting
with the copy's settings once more, in a new snapshot: a setting written in the database after the last check and
before the commit is caught there, and any difference (`config_differs`) or failed read withdraws the seal, so the
watermark goes invalid with a full obligation. A setting written after that last read is not caught, the same as a
write to any other table after a check.

A serving process closing with shadow mode still on and unrepaired relations waits up to 2 seconds for one last repair pass
before it stops, so a close can take up to 2 s longer. On PGLite the drain gets at most the configured close timeout (`GBRAIN_PGLITE_CLOSE_TIMEOUT_MS`, 5 s by default) minus elapsed close time and a 2.5 s reserve for the pipe flush and database close, never less than zero or more than 2 s. A drain with no time left starts no repair pass: the relations it took stay owed
and are handled as for a drain that hit its bound (below). PGLite cannot cut short a read it has started, so on PGLite the
drain starts a read only when the slowest read of that drain so far, plus 100 ms, still ends inside its bound; a read that
does not fit stops the drain as the bound would. Known limit: a read slower than every read before it in the drain (the
first read has none before it) can still run past the bound. On PGLite, the short wait (up to 1 s) for a pass still running
after the drain counts against the same budget. This bounds the added repair wait, not the entire disconnect. A pass that does not finish in that time is stopped, and its relations stay owed to the
next session. If the close coalesced relations still waiting for repair, hitting the bound attempts to append an `exit_cap`
pass to `reconcile/passes.jsonl` (`error` is `exit_cap`, `unreconciled` lists only those coalesced relations; the record is appended without reading the
existing pass log). A dirty pass
already queued or running with no newly coalesced relations writes no `exit_cap` record; a failed log write also leaves
none. A recorded `exit_cap` makes status read `reconcile.state: error` while it is the latest pass counted in the evidence
epoch; no readiness criterion reads that field. When the wait runs out the close does not ask the child to confirm a seal (it would queue behind the same slow repair),
and it tells the child the seal is refused (`drain_capped`), so the close writes no seal at all: the next session starts with an invalid watermark and a full obligation. That obligation is
not recorded per relation; only an `exit_cap` pass, when written, names the coalesced relations.

On Postgres, shadow mode hooks every table in the brain's schema, including tables gbrain did not create; stop removes the
hooks. Saves to those tables are slower and write evidence rows while shadow runs.

A serving process on a brain with a separate direct pool (Supabase, or an explicit direct URL) leaves none of its direct
connections out of the seal. Until the driver proves each socket, they are checked as any other connection. One that
was recently active refuses the seal (`other_backend_recent`). A connection whose login may not write a copied relation
is not waited on by that check, but it still refuses the seal while it has a write transaction open (`other_writer_open`)
or while the writer hooks recorded it as a writer (`other_writer_live`).
Until the driver change lands (due Fri Dec 4), a brain with both a pooled and a direct URL refuses the seal while any of its direct connections is active or was used in the last 61 seconds, so a session that used its direct pool late reaches valid only after a full reconcile pass.

<a id="digest_mismatch"></a>
### `digest_mismatch`

The final relation digests or sequence checks differ. The old engine keeps authority and the diagnostics are kept.
Report them; never retry blindly.

<a id="route_override"></a>
### `route_override`

An environment variable or service definition still selects the current engine. The plan names it, never its value.
Needs the user to remove it.

<a id="host_access_unbound"></a>
### `host_access_unbound`

An observed writer host has no credential for the shadow host. Needs the user to bind one per host.

<a id="host_access_changed"></a>
### `host_access_changed`

A host would read something different through its planned credential. Needs the separate access approval
(`--accept-access-change --expect <hash>`); the swap approval never implies it.

<a id="fingerprint_semantics_differ"></a>
### `fingerprint_semantics_differ`

The fingerprint probe found a stored fact whose fingerprint would differ between the engines, or, on a server whose
characters all agree, a probe mismatch (see [the fingerprint rule](#fingerprint-rule)). Stock Postgres reports corpus
mismatches on rare characters; that alone does not refuse. Report it; not retried until the facts, the engine or the
source host change.

<a id="folder_rules_unserved"></a>
### `folder_rules_unserved`

The brain has folder rules (`.gbrain/access.yml` in a source, or access rule rows). The Rust engine cannot edit them
yet (`gbrain access rule add`, `rm`, `revert` and `import` refuse on Rust), so a swapped brain could not change who
reads its folders. It lifts by itself in a build whose Rust engine reports the `access_control` capability (every
access-control member served, rule edits included); `gbrain engine swap --to rust --plan` then lists no folder-rule blocker.

<a id="remote_access_unserved"></a>
### `remote_access_unserved`

Remote callers use the brain: an active access token, an OAuth client or remote MCP. The swap does not move such a
brain yet. The Rust engine checks bearer tokens, but some remote fact reads refuse by name (RUST_ENGINE.md row 32e-b-5).
Not retried until a release lifts this gate. The refusal gives counts only, never a token name or hash.
For a brain with an OAuth client, the refusal also stays until the Rust engine keeps refresh-token families: on Rust,
OAuth apps must sign in again each time their access token expires, until refresh-token family revoke ships on Rust.

<a id="shared_publication_unadopted"></a>
### `shared_publication_unadopted`

A managed brain enables shared skill publication, but a live source with a local path (not archived, not the storage
shelf) has no active worktree owner registered at writer protocol 2: it has no binding of its current incarnation, or its
binding's worktree is not `active`, or the worktree's current owner host and epoch have no protocol-2 registration. The
Rust store keeps one publication flag for the brain and opens it only when every such source meets that, so the swap
would turn off a publication the primary allows. The plan lists the blocker and the run refuses it before the recovery
checkpoint, before the drain and inside the fence transaction, so the primary stays writable. Register the owners (or
archive the source) on the old engine, then plan again.

<a id="brain_in_use"></a>
### `brain_in_use`

Another process holds the brain: a `gbrain serve`, a shadow-serving process or a running command. The swap holds the
brain for the whole run. Stop that process, then run the swap again. On a Postgres brain, any other gbrain session
connected to the database counts (by its `application_name`), on any machine: stop `gbrain serve`, workers and
autopilot first, because the write fence would refuse their writes.

<a id="checkpoint_unavailable"></a>
### `checkpoint_unavailable`

A Postgres brain's recovery checkpoint cannot be taken: `pg_dump` is not installed, it is older than the server, or the
disk under the gbrain home has less free space than the database. The message names the version or the space needed.
Nothing was written. Install the PostgreSQL client tools at the server's version or newer, or free the space, then run
the swap again.

<a id="failback_unavailable"></a>
### `failback_unavailable`

There is no finished swap to undo: no run record, a run that never switched, a config that does not name the Rust
engine, or an old primary that does not record the run at cutover. It also refuses when a read call cannot return
every row (a source removed on Rust, or 1000 or more open loops of one status in a source), when a page that changed
keeps its body in segments, or when a fact was added on Rust after the swap (its fence row, event type, dimension
and attribution columns have no read call). A managed brain also refuses with one of six reasons, named first in the
message: `managed_not_drained`, `managed_identity_changed`, `managed_publication_changed`, `managed_source_identity`,
`managed_unbounded` and `managed_export_unserved` (see [failback of a managed brain](#failback-managed)). A managed copy
that stopped with an error refuses too, and the record names the error's code. Nothing was written, except that a
stopped managed copy keeps the rows it wrote on the fenced old primary. Read
`gbrain engine swap --status` and report what it shows.

<a id="failback_mismatch"></a>
### `failback_mismatch`

After the copy, a read call answered differently on the old primary than on the Rust engine. The Rust engine keeps
authority and the old primary stays fenced with the partial copy, which no client reads. A write that reached the Rust
engine during failback is the usual cause: stop every writer and run the failback plan again once; report a second
mismatch.

For a managed brain a difference in a managed relation (or in the mode record after the switch) is the same refusal with
code `failback_managed_mismatch`; the message names the relations. The record stays at `copied`, the Rust engine keeps
authority and the old primary stays fenced.

<a id="verification_incomplete"></a>
### `verification_incomplete`

The run could not prove the engines equal or could not finish a state: the checkpoint did not verify or changed, the
fence could not be put in place, a reconcile failed, the id counters did not pass, or the route probe did not see the
Rust engine. The old engine keeps authority (a failed probe undoes the switch at once), the diagnostics are in the run
record, and `--resume` retries the step, up to three times before you report it.

The run also refuses `verification_incomplete` when its count behind the fence finds rows the Rust store has no home
for; the message names each gap and its count. A brain that took such rows after the seed (a belief ledger, a
shared-skill catalog) waits until a seed copies that table.
