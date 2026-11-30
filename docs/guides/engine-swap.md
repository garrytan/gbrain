# Moving a brain to the Rust engine: the swap plan

The Rust engine is opt-in. An existing brain moves to it by an engine swap, after a shadow has run beside the current
engine long enough to prove it gives the same answers (docs/designs/RUST_ENGINE.md, "Shadow mode and swap"). This
guide covers the plan, the run for a PGLite brain, its resume and its status. This build moves a PGLite brain to the
Rust engine only: a Postgres brain is refused with `checkpoint_unavailable`, and there is no way back inside this
build (`--to postgres` and `--to pglite` are not available).

**Say to your agent:** *"Is my brain ready to move to the Rust engine?"*

**Say to your agent:** *"Show me the engine swap plan and what still blocks it."*

**Say to your agent:** *"Move my brain to the Rust engine with the plan I just read."*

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
(reason `managed_storage`), because the Rust engine never holds managed storage. Otherwise it reads the worktree
refresh journal and the shadow status, and lists. The shadow status is the same document `gbrain engine shadow
status --json` prints for this brain; with no shadow for it, the verdict is `NOT READY` with reason `no_shadow`:

- the verdict, `READY` or `NOT READY`, and the refusal a run would give;
- one row per readiness criterion (below), each `pass`, `fail`, `missing` or, for criterion 8, `reported`;
- the environment variables set on this machine that can select the current engine (`GBRAIN_DATABASE_URL`,
  `DATABASE_URL`, `GBRAIN_HOME`, `GBRAIN_BRAIN_ID`), by name only, never their values;
- the launchd and systemd user service definitions with `gbrain` in their name, and which of those variables each one
  sets, by name only. A definition the plan could not read is marked `unread: "read_failed"` in the JSON plan and
  "unreadable, names unknown" in the text plan; it is not listed as setting none, so read it yourself;
- the blockers: what this brain uses that the Rust engine cannot serve yet (folder rules, remote callers), each with
  its refusal reason; a run refuses while any is listed;
- the free disk space where the brain lives;
- a plan hash that binds the verdict, each criterion's state, the routes, the blockers and the readiness policy in force (an override
  applying or expiring changes it), and ignores the time and the free space.

Two plan items wait for the run's machinery, and the plan names them instead of guessing:

- **Capability report.** It compares what this brain uses with what the Rust engine serves, read through the addon
  loader. That wiring lands with the CLI connect PR, so the report comes with the run.
- **Expected write pause.** The pause is the drain plus the final digest, measured under the write fence the run
  builds. The plan has no fence to measure.

`READY` is evidence, not permission. A `NOT READY` plan can be read but not run. There is no readiness override.

<a id="run"></a>
## The run

```bash
gbrain engine swap --to rust --yes --expect <hash>   # run the plan with that hash
gbrain engine swap --status [--json]                 # the recorded run, without opening the brain
gbrain engine swap --to rust --resume [--json]       # continue a stopped run from its last state
```

The command never prompts. Without `--yes` it answers `confirmation_required` (exit 3) with the plan hash to approve.
`--yes` needs `--expect`, and `--expect` needs `--yes`; `--plan`, `--yes --expect`, `--resume` and `--status` are
exclusive.

<a id="swap-gates"></a>
### When a run may start

A run, and a resume, checks three things before it reads a plan or writes anything:

- **The brain is PGLite.** This build takes a checkpoint of a PGLite data directory only. A Postgres brain is refused
  with `checkpoint_unavailable` and nothing is written to it.
- **The swap is open.** The opt-in swap opens Thu 2026-12-03 00:00 Pacific (2026-12-03T08:00:00Z). Before that, a run
  or resume is refused with `swap_not_open`; the plan and `--status` still work.
- **The shadow evidence is from a build at or above the swap floor.** The shadow records the adapter build that
  produced its evidence (`adapter<N>` in the evidence epoch). The floor, `SWAP_MIN_ADAPTER_VERSION` in
  `src/core/engine-swap/policy.ts`, is the first adapter number that carries the swap safety fixes. Until all of
  them have landed, the floor is 1000, above every adapter number in use, so every run is refused. Evidence from an
  older build, or with no readable build record, is refused with `swap_build_floor`: shadow again on a current build
  for the readiness window.

A run then checks, before it writes anything: that the plan for the brain as it is now has the hash you approved
(`preview_changed` otherwise), the blockers above, the readiness verdict, the routes, that no other process holds the
brain (`brain_in_use`), and that the Rust engine addon loads. Then it goes through these states, each recorded (0600,
under `.gbrain/engine-swap/`) before the next starts:

1. **Checkpoint.** A copy of the PGLite data directory, written and verified: it loads into a fresh PGLite with the
   same row count in every table. A later step checks its hash again and never uses a checkpoint that changed. See
   [the checkpoint](#checkpoint).
2. **Fence.** Pending requests are drained, then every table of the old brain gets a database-enforced write fence:
   a write that is not part of this run is refused. The fence stays after the swap. The same transaction first reads
   the storage mode `FOR SHARE` (see below), so a brain that turned managed storage on after the plan is refused with
   `managed_storage` before the fence goes up.
3. **Verify.** A final reconcile copies anything the shadow missed, the Rust id counters are raised to at least the old
   brain's highest ids (sequence values included), a second reconcile must find nothing left to repair, the fingerprint
   probe must pass, and every copied relation must have the same row count and digest on both engines.
4. **Switch and probe.** The config file is switched to the Rust store, then a fresh `gbrain` process opens the brain
   the normal way and must report the Rust engine at that store. Only then does the run report success. If the probe
   fails, the config is put back at once.

A run that stops (a kill, a full disk, a failed digest, a failed probe) keeps its last state and a diagnostic id;
`--status` shows them and `--resume` continues. Until the switch, the old engine keeps authority.

<a id="storage-mode-lock"></a>
### The storage mode is read under a lock

The Rust engine never holds managed storage, so a brain that turns it on between the plan and the fence would be
fenced and then fail at the cutover. The run closes that gap. The plan the run re-reads takes its last storage-mode
read `FOR SHARE` inside a transaction, and the fence transaction and the verify and switch steps of a resume do the
same. On Postgres the share lock waits out a concurrent activation (a `FOR UPDATE` of the row) and an activation
waits for the run's transaction; the lock times out after 5 seconds with `brain_in_use`. `--plan` takes no lock and
stays read only.

<a id="checkpoint"></a>
### The checkpoint

The checkpoint is written under the gbrain home (`.gbrain/engine-swap/<brain>/checkpoint-<run>.tar`), never in a brain
repo. The directory is 0700 and the file 0600. It holds every page, fact and token of the brain, so gbrain never
prints or uploads it; the run record keeps only its path, size and SHA-256.

The run never deletes a checkpoint. Keep it until you have accepted the swap and no longer need the old engine's data;
then delete the file yourself.

<a id="resume"></a>
### Resume and status

`--resume` reads the recorded run, not a plan. It re-checks what the previous steps left (the checkpoint hash, the
fence), the gates above and the storage mode, and continues from the recorded state. A checkpoint file the run wrote
but never recorded is replaced, never trusted. A second run of the same brain is refused while one is recorded and not
finished. After the switch the config names the Rust engine, so a `--resume` of a run that stopped after the switch
rebuilds the PGLite source from the record and finishes the probe; with no unfinished record, the command answers that
the brain already runs on the Rust engine. `--status` reads the record without opening the brain.

A hand-edited config `"engine": "rust"` is outside every swap guard and is unsupported.

<a id="fingerprint-rule"></a>
### The fingerprint rule

Facts are deduplicated by a fingerprint of their normalized text (lower case, collapsed whitespace). Before authority
moves, the run probes the PGLite engine's fingerprint function against the Rust engine's. If the server's `lower()` or
whitespace class differs from the Rust engine on some characters, the run stops only when a stored fact holds one of
them (`fingerprint_semantics_differ`, with the count of such facts, never their text). PGLite differs on none.

<a id="readiness"></a>
## Readiness criteria

The plan reads the shadow status (`gbrain engine shadow status --json`). A missing or malformed field is `missing`,
never a pass: a count below zero or not a whole number, a read minimum of 0, a negative lag and a recall outside 0 to 1 are malformed. With no shadow running, every criterion is `missing`.

1. At least 14 days of shadowing in the epoch (a dated override can lower this: until the end of 2026-12-08 PST, 5 days count
   for a brain without managed storage; the swap report prints the minimum in force and its source under this criterion, and `gbrain engine shadow status` and `gbrain engine shadow report` use the same minimum for their earliest READY date and time, in UTC, rounded up to the next minute (when rounding up would reach the override's expiry, they print the exact time to the millisecond instead, since the brain is not ready at the expiry, and name the time the override ends); when `start`
   recorded managed storage, they label a shortened date "applies only to brains without managed mode"), follower lag p99 under 60 s (a write the follower rechecks table by table counts from its commit to the reconcile pass that settles its table), three consecutive clean reconcile passes,
   the newest of which finished under 24 hours ago (`reconcile.last_clean_full_pass_at`; only a finished clean full
   pass counts, never a carried seal or a half-done pass, and a status without the field is `missing`), no unseeded gap
   rows, and a follower that is caught up. "Caught up" needs the follower's state, current lag, queue depth
   and coverage watermark in the status; a status that leaves any of them out is `missing`, never a pass, and a
   follower whose state is not `following` (a stopped follower, whose last file can still show lag 0, or one that
   needs a reseed) or with lag, a queue or an invalid watermark fails.
2. Every operation class used meets its minimum of successful read comparisons, at least 10,000 reads in total, with
   no `capability_missing` in the last 7 days.
3. Zero unresolved `rust_error` and zero unexplained `diverged` results in the last 7 days.
4. The search arms agree: trigram exactly; keyword and title exactly under the `ts_rank` ranker (or E1 and E2 at
   least equal to PGLite and Postgres under the default ranker); vector recall@10 at least 0.98 and at least the
   primary's.
5. Zero unexplained differences on at least the brain's own write bar of compared writes:
   `min(1000, max(100, window x W))`. The window is criterion 1's shadow minimum in force (5 days while the opt-in
   override applies, until the end of Tue 2026-12-08 PST; 14 days after). W is the brain's qualifying writes a day
   (`putPage`, `deletePage`, `addLink`, `addLinksBatch`, `removeLink`), from the shadow's own call counts with
   sampled-out calls included, over the window (a shorter call history is scaled to a per-day rate). Each call is
   counted and flushed to stable storage as it happens (the day file and its two directories are flushed on every qualifying write, about 3 ms on a cloud disk), so
   a crash, even a host crash, cannot keep a comparison and lose the calls that set its bar. If a count cannot be
   written or flushed, the shadow leaves a marker on disk and criterion 5 has no evidence until the count is flushed;
   if the process ends first, the count is lost and the marker keeps criterion 5 without evidence until the marker's
   day is outside the last 14 days (the length of call history the bar reads, whatever the window). A call history that
   counts fewer writes than were compared (deleted, or lost in part) is no evidence either, never a bar of 100. Each
   flushed day is also recorded on its own, with its size, so a day of call history in the last 14 days that is lost
   later (deleted, emptied or cut short) is no evidence too, even when other days hold more calls than were compared
   and even after a later write starts the day file again. The plan names
   the bar, the window, how W was computed and the compared count. Below the floor of 100 the check stays closed. A
   shadow that cannot compare writes (`capability_missing`) has no evidence. A brain that can opt in (one without
   managed storage) shadows with every write compared (rate 1.0), so the bar is reachable in 5 days; each save is
   about 2x slower while that shadow runs. A brain with fewer than 20 qualifying writes a day cannot reach the floor
   in a 5-day shadow.
   When the compared writes fall short of the bar, the plan says why: `write_bar_not_reached` with the share of the
   epoch's qualifying writes that were compared, the sampled writes that were not (`uncomparable`,
   `capability_missing`), and after how many days of shadow the bar is reached at that share; or
   `write_bar_unreachable` when none was compared. When the call history's qualifying writes in the days of the epoch (at most
   14) number fewer than were compared, although the whole history still holds enough (for example, a long epoch), `write_bar_not_reached`
   says the call history is missing writes and gives no day estimate. The bar is never lowered and an uncompared write never counts.

   **A criterion 5 pass covers the pilot page and link writes only.** For a sampled
   `putPage`, `deletePage`, `addLink`, `addLinksBatch` or `removeLink`, shadow mode copies the rows the write touches from
   your brain, applies the same write to a throwaway Rust store built from that copy (never the live shadow store, never
   your brain), and compares the changed pages and links. The throwaway store holds copies of page content, which may be
   private, so it lives in a `scratch/` directory in your gbrain data home beside `shadow/` (mode 0700, owned by the user
   who runs gbrain, never in a shared temp directory), for one comparison only: it is deleted when the comparison ends,
   however it ends, and a killed shadow's leftovers are swept the next time shadow mode starts. The shadow's own evidence
   files hold no page content. The comparison counts as `comparable` when the two read-backs match and `unexplained_difference` when they do not.
   A write that cannot be checked (the copy could not be read or loaded, the write failed on either side, another write landed in between, it touched too many rows, a copied page is soft-deleted, the source holds
   a withdrawn or purged fact (the primary then serves a redacted body the copy does not have), the Rust store cannot keep
   a copied column, or the shadow could not record that a comparison was starting) is `uncomparable` and never counts as
   `comparable`. On a Postgres brain, which other processes can write, a data fence catches another writer: every copied row
   outside the write's own footprint must be unchanged afterwards, no link may have appeared between the copied pages that
   the write did not add (a link counts as the write's own only when its from page, to page, type, source and origin page
   all match what the write named; a link that names no origin matches only a row with no origin), and a `putPage` must
   read back the revision it returned (or, when its transaction wrote the page again, the revision the page was about to
   commit with); otherwise the sample is `uncomparable` (`moved`). The serving process's own count of writes to pages
   or links (a write nothing can describe counts too; bookkeeping writes, such as journal, effect and lease rows, do not, and neither does a journal statement the follower cannot map whose writes touch only those rows: the protocol declaration, the counter lock, the request completion, the publication's effects insert, the effect completion, the effect's transaction settings and its guard and claim-row locks; a page or link row in the same batch, or any other unmapped write, still counts) also marks a sample moved, except for an in-transaction page write whose
   page was pinned just before the commit (its revision and compared fields, read again afterwards) and whose fence
   completed: for that write the fence and the pin decide. A pin that cannot be taken because another call is still
   running leaves the sample `uncomparable` (`in_transaction_busy`), never a match. A PGLite brain samples no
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
   so criterion 5 reaches its bar later. Because the owner's epoch never changes during its life, an epoch change while a replay is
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
   at most 1) sets another, or the brain has no managed storage, where `start` compares every write (rate 1, above); it is separate from the read sample rate. Above about a 0.05 sample rate, bursts of writes only add `queue_full` (uncomparable) samples, because the child replays one write at a time and holds at most 256 in all (the one replaying and those waiting; also at most 16 MiB of sample text), so a burst of a few dozen writes is replayed, not shed. A sampled write that never reaches a verdict (the pipe refused it, its read-back was still running at disconnect, it was still queued when the child hit its exit deadline, the command exited with it still in the pipe, or the child that got it was started while another child still owned the store) is counted `uncomparable` as `send_shed`, `readback_abandoned`, `child_exit_deadline`, `pipe_unflushed` or `no_epoch`, never dropped and never comparable (a disk that stops taking writes once the owed record is down leaves the session owed, so status reads no evidence). `pipe_unflushed` is a command that exited with samples its pipe never delivered (it waits up to 2 seconds for the pipe; the child counts the difference between the samples the command owed and the ones it read, so each is counted once). Only lost page and link writes count there: the owed record also states how many owed samples were page and link writes (`owed_qualifying`), and a lost sample of any other write, which would have been `capability_missing`, is counted under `capability_missing_by_family` as `pipe_unflushed_nonqualifying` instead of against the compared share. The same split applies when the next shadow child settles a gone session (`receipt_orphaned` and `receipt_orphaned_nonqualifying`), from the qualifying part already settled (`settled_qualifying`). An owed record from an older version counts every lost sample against the share; `no_epoch` is a child that could not record results because another child still owned the store (neither is a child crash). The serving process records `send_shed` and `readback_abandoned`, and a child with no epoch records `no_epoch`, in a small file beside the tally without taking the tally's lock, so a busy lock can never stall a write; the shadow child adds them to the tally, and until it has, `gbrain engine shadow status` reads them as replays with no verdict, so no evidence; a journal that cannot be read, or that ends in an unfinished line while its writer is alive, reads the same way, and an unfinished line whose writer is gone is counted once as `lost_unreadable`. Every sampled write the command hands to the child is owed first: before any sample line reaches the pipe, the command writes a small `write-owed.<session>.json` file stating everything it has accepted for that child (flushed to disk, file and directory), and the child settles each sample in its own tally save, in the same atomic write as the count it adds (a verdict, a `queue_full`, a lost count, an unreadable line each settle the samples they stand for). Status reads `measured` only when, for every session, what was owed is no more than what was settled, so a session with nothing in flight blocks nothing and a long-running brain reads `measured` between samples; a session blocks only while one of its own samples is waiting to be sent, in the pipe, queued, replaying or waiting to be saved. Status lists a session whose owed count is not settled, or whose owed file cannot be read, in `outstanding_sessions` (at most 8 names) and counts each once in `unresolved_replays`. At the end of its input the child books what the command owed and it never read as `pipe_unflushed` (the page and link writes; the rest as `pipe_unflushed_nonqualifying`), and removes the file only once the command closed it and the settled count read back from disk covers it. A session whose child is gone (it was seen to exit, its process is not running, or its file is closed or abandoned and more than 10 minutes old) is settled by the next shadow child that owns the store: what it never settled is added once (the page and link writes as `uncomparable` `receipt_orphaned`, the rest as `capability_missing` `receipt_orphaned_nonqualifying`) and the file removed (a dead owner whose replay was in flight counts that one sample twice, never fewer; a reused process number can hold a session open for up to 10 minutes). A command that is killed outright (SIGKILL), or that exits while the disk still refuses its owed record, loses the samples it had accepted but not yet handed to the pipe (they stay staged until the record is written, and none reaches the pipe before it is): outside a flush window (below) the count is too low, and no mismatch is hidden. To keep the cost of that record off every save, plain weight-1 samples share one record: the first sample of a burst writes a `write-owed` record marked as an open window (`v: 2`, `open_until`) and later samples join it, and the record that states the full count is written when the window closes (100 ms after it opened, 256 samples, a disconnect, an exit, or any sample that carries known loss) and before the window's lines reach the pipe, so a save pays about two durable writes (the file and its directory are each flushed, about four fsyncs) instead of one per turn. While the window is open the session reads unsettled, never `measured`. A kill inside a window loses a number of samples the file cannot state: the next owner books one `uncomparable` `write_window_lost` for the window, status counts it in `write_windows_lost` (the larger of the tally's `write_window_lost` count and the count of lost-window sessions, so a session with a lost window counts once however many files it has on disk) and reads no evidence for the rest of that epoch, and the swap check shows criterion 5 as `missing` (no evidence), never as a pass. The booked window leaves a blocker in a file of its own, `write-owed.window-lost-<session>.json` (the shape of a tombstone: `v: 2`, `booked_epoch`), until the epoch ends. Three writers on the owner side write it, all under the tally lock: the owner pass, the owner worker's end-of-input booking and the tally fold; the serving command never writes it. The owner pass removes a booked blocker once its epoch is over; a blocker whose window was never booked, over a session that closed normally, is dropped when the owner pass or the owner worker's end of input settles that session; every removal holds the tally lock, like every other owed-file removal. The blocker is written before the window is booked, so none of the serving command's own record writes can drop it and it never lacks its epoch; a pass of a later epoch deletes the blocker of an earlier one, and only while the epoch it began in is still the current one (a pass the epoch has moved past removes nothing, because the file may be the new epoch's), once that session's serving process is gone (while it is alive, its delayed record may still come, and the blocker keeps the samples already settled from being booked again; an older gbrain stays blocked for that long, never longer than the process lives). An older gbrain reading the same directory cannot read it, so it still reads the epoch as unresolved. Tombstones that earlier builds kept in the session's own `write-owed.<session>.json` file are read in place; nothing converts them. When builds share one shadow directory, two limits remain, both about the older build only: (1) if the owner worker dies after it saved the booking and before its cleanup, the settled marker and the blocker are both on disk until the next pass of this build, and the release before this change (424b0fa0cf) counts that as 2 lost windows, not 1 (this build counts 1, because it counts sessions, not files); (2) that older release forgets a session's settled count when it saves the tally once the session's own file is gone, so if the serving command then publishes a late record for the session and the older release's own pass books it, it books the whole record, counting samples this build already booked a second time (more lost writes, never fewer; this build keeps that count in the tally's `settled_before` and in the blocker, so it is not lost). If the fold cannot tell whether a blocker is on disk (an I/O error on reading it), it commits nothing and reads the lost lines again on the next pass, so a window never settles without its blocker; a blocker file that stays unreadable stalls that fold (the lines are still counted by status), which keeps the write check closed. In short: an older build's over-count only keeps the write check closed; it does not reset or extend shadow days, because the lost-window count is not an epoch input. One counting exception for this build: after a crash inside a write window followed by an epoch rotation, the late owed samples are booked once as uncomparable receipt_orphaned in the new epoch (base dropped them silently); the window is never booked twice; this adds to uncomparable only and does not change criterion 5's pass rule. If the marker cannot be written, that sample is refused and counted `send_shed`, and a marker that may still stand is replaced by a record of what was accepted within about 100 ms. If closing a window fails part-way, the command keeps the lines staged, retries the close, takes no further sampled write until a close is durable and counts each one it refuses as `send_shed` (a failed close is a failed owed write like any other: the exact record is kept and the pending marker below is left until the disk takes it, so status reads no evidence meanwhile); a sampled write the sampler cannot journal is owed to the record at once. After an upgrade, a command killed inside a window can leave a marker that an older gbrain does not read; that older gbrain reads the session as unsettled until a newer shadow child settles it. A child whose epoch is no longer the current one, and a client child, cannot write the tally: they write their results as lost lines that name the session (`epoch_retired`, `no_epoch`), at most every 2 seconds, for the owner to fold in. Each such line marks a page or link write it settles (`q: 1`), so the owner adds it to `settled_qualifying` and books the rest of an ended session by kind (`receipt_orphaned_nonqualifying` for the part that was not page and link writes); lines an older version wrote carry no mark and are counted the old, stricter way. A write sample line that reached the child cut short is split the same way: its page and link writes count `uncomparable` `line_unreadable`, the rest `capability_missing` `line_unreadable_nonqualifying`. A child whose saves keep failing for 60 seconds while it holds results it could not save exits, and the next owner books them. Lost lines that name no session (an older version wrote them) and `write_samples_unrecorded` fault lines an older version wrote read as no evidence for the epoch (`legacy_lines`, `unrecorded_sample_faults`); `write-sent.*` receipts an older version left are still read and settled as before. The swap check waits up to 60 seconds for a moment when every sample is settled (it takes the first such read) and otherwise refuses criterion 5 with `brain busy: no 60 s lull with all samples settled; retry when idle`: the child keeps up only below ~19 samples/s on this VM, so a brain that writes faster than the child replays has no such moment, and a long sync-import (once sync-import writes are compared) holds the check closed until it finishes. Every sampled write of another family is counted
   `capability_missing`, by family, never compared, so `gbrain engine shadow status` and the swap plan name the families sampled so far, which stay unchecked. A sampled write outside a transaction waits (at most 2 seconds) for one small read of the rows it
   touches before it runs; if that read is slow, the write goes ahead untouched. `put_page` and the page write of an import (sync included) run inside a
   transaction, as does the link write of the `links` effect that follows a `put_page` (its own transaction), and a sampled write in a transaction is compared too: it reads the same rows on the transaction's own connection before it sends the write, in a
   savepoint that is always rolled back (on a Postgres brain a page write reads the page once more the same way just before the commit, the pin above, and a call still running then leaves it `uncomparable` as `in_transaction_busy`), and it is read back and sent only after the transaction commits. A transaction that rolls back drops its samples, and
   one that holds several writes sends one sample per write after the commit. The savepoint is taken only when no other call is running on the
   transaction: a call that started before the write and has not finished (how a pipelined import sends an update's version row beside its page write) is waited for first, at most
   2 seconds, with every later call held behind the read so their statements keep their order. A call that does not finish in that time, or that runs a callback of its own (a nested
   transaction), is not waited for: nothing is read and the sample is `uncomparable` (`in_transaction_busy`), because that call's later statements would run inside the savepoint and be rolled back with it.
   The outermost transaction's commit or rollback waits until every started sampled write has been sent, so a sampled write is never sent after its transaction ended; it also waits, at most
   2 seconds, for the calls its callback started and did not await. If one is still unfinished then, the transaction ends as it would without the shadow and the samples whose write had not finished are
   `uncomparable` (`drain_timeout`).
   The follower reads the rows a write will change first only outside a transaction ([ENGINES.md](../ENGINES.md), Follow); inside one it reads nothing first, so with write sampling on the sampler's read above is the only shadow read a transaction's calls can wait for.
   Only writes of the outermost transaction are compared; one inside a nested transaction (a savepoint) is
   `uncomparable` (`in_transaction`). A link or delete write in a transaction is `uncomparable` when any other write of the transaction, before or after it, could change what it reads back
   (`in_transaction_prior_write`, `in_transaction_later_write`): only a version row and the bookkeeping below do not count, including the `links` effect's own statements (its row locks,
   its transaction settings and its effect row's completion). A page write is also `uncomparable` when: another write to anything the comparison reads came before it in the same transaction
   (`in_transaction_prior_write`; a version row from `createVersion`, a `putPage` of another page, and a write to a bookkeeping table do not count); the same page is written twice
   in the transaction (`in_transaction_same_page`); a later write in it changes the page or its links (`in_transaction_later_write`; the chunk, alias, tag and projection writes an
   import makes after the page do not count, and the contextual-retrieval stamp it makes is replayed with the write; a write inside a nested transaction that rolled back is forgotten; a raw write counts as bookkeeping only when every table it writes is `persistence_counters`, `persistence_effects`, `persistence_requests`, `op_checkpoints`, `write_gate_receipts`, `sources`, `timeline_entries`, `takes`, `content_chunks`, `page_projection_jobs`, `config` or `wanted_links`, except that one `LOCK TABLE` statement standing alone is bookkeeping whatever table it names (it changes no row), while a batch that holds a lock among other statements is checked whole by the table rule; and the three page updates a sync or `put_page` makes after the write are matched by their exact text, so a changed statement is an ordinary write); or it carries an option the Rust store does not take (`unknown_option`: only `sourceId`,
   `allowEmptyOverwrite`, `expectedRevision`, `force`, `inline` and `contextualRetrieval` are carried).
   **Limits, named plainly.** (1) An import page write (the one a sync makes, and the one `put_page` makes, which write through the same import) sends the `contextualRetrieval` option unless the page's resolved mode is `none`. The Rust store takes the option and stores the same stamp as the primary, so a default-mode sync import or `put_page` page write is compared like any other, and counts toward this criterion. (2) A new page whose import adds tags is compared like any other on a Postgres brain: the tag write moves the page's revision after the page is written, and the pre-commit pin reads the revision the page commits with, so that is not `moved`. (3) On a Postgres brain, creating and updating a page through `put_page` or a managed sync can both be comparable (an update's page write waits for the version row sent beside it, so the update costs one more round trip while it is sampled); a managed sync that updates a source whose sync state is recorded (`sources.last_commit`) can also be `uncomparable` as `preimage_not_loaded`, because the Rust store does not keep that column. (4) The warm single-write lane (a reserved connection's own transaction, which the persistence consumer lends to single writes) is sampled like any other transaction: the preimage is read after its first statement, so a first statement sent ahead of BEGIN's answer stays first, and the same fail-closed reasons apply. Reads, follow and writer evidence for that lane are unchanged. (5) The `links` effect after a `put_page` adds its links with a `link_kind`. The Rust `addLinksBatch` now accepts that field, so it no longer causes `rust_write_failed` when those samples are replayed; every other comparison check still applies. **Chunks, tags, aliases, timeline entries and takes are not compared**, so a criterion 5 pass still covers the pilot page and link writes only.
   Criterion 5 covers the pilot page and link writes (putPage, deletePage, addLink, addLinksBatch, removeLink) only (#10350, #10360, #10382, #10390). These write types are not compared and get named lines in the swap report: chunks, tags, aliases, timeline entries, takes, facts, fact withdrawals, open loops, sources, owner-only marks and the decide store.

   The swap report prints one line under criterion 5 for each of those types: `chunks: sampled 3 (content_chunks 3)`, or `chunks: not sampled` when the shadow sampled none. A type reads the `capability_missing_by_family` keys named for it: chunks `content_chunks`; tags `tags`; aliases `page_aliases`; timeline entries `timeline_entries`; takes `takes`; facts `facts`; fact withdrawals `fact_withdrawals` (forget's raw insert; the withdrawals a slug change moves are counted under `pages:updateSlug`, a page write); open loops `open_loops`; sources `sources`; owner-only marks `owner_only_marks`; the decide store the eight keys `decide_state`, `decide_spend`, `decision_receipts`, `decide_calibrations`, `decide_proposals`, `decide_review_proposals`, `decide_review_queue` and `decide_sweep_deferred`, summed, with the count of each key that was sampled in parentheses. A raw SQL statement and a typed member outside the write map are counted under the first table they write, without its schema, so a raw timeline, takes or sources write lands on that type's line; a quoted table spelled like a report key (with a `:`, or `raw_sql`) is counted under `other`. Three more lines read the rest the same way: `side tables` (`wanted_links`, `link_transitions`, `page_retrievals`, `mention_index_status`, `page_mention_state`, `memory_proposals`), `process bookkeeping` (`persistence_effects`, `persistence_requests`, `persistence_counters`, `persistence_consumers`, `op_checkpoints`, `op_checkpoint_paths`, `sync_notifier_leases`, `sync_notifier_sources`, `sync_wanted_markers`, `session_context_state`, `write_gate_receipts`) and `no row written` (every `no_row:<member>` key: a typed member that only sets transaction settings or takes locks, such as `declarePersistence`; a raw `LOCK TABLE` or `SET LOCAL` writes no row and is not sampled at all). One more line, `other write families sampled: <key n, ...>`, lists every other sampled key (or `none`), so no sampled count is hidden. The next line says `named, not verified`: every count on these lines is a sampled write that was not compared, and none counts toward the comparable count or the write bar. In `--json` the same lines are `lines` on the criterion 5 row; `detail` and every other field are unchanged. The tally keeps at most 128 keys for families no line above names and files the rest under `other`; a key a line above can name (each named type's keys, the side tables, the bookkeeping tables, `raw_sql`, the lost-line reasons, and each `no_row:`, `unmapped:`, `pages:` or `links:` key of a member the shadow samples) always keeps its own key, so its line never reads `not sampled` and the key never folds into `other` for writes that were sampled. Only tables no line names fold.

   The last two lines are criterion 5's named losses, and they read the same here. Named loss: only putPage, deletePage, addLink, addLinksBatch and removeLink are compared, so these other page and link writes are counted capability_missing and are not compared: pages:deletePages, pages:softDeletePage, pages:softDeletePages, pages:restorePage, pages:purgeDeletedPages, pages:updateSlug, pages:refreshPageBody, pages:refreshPageOrigin, pages:updatePageContextualRetrievalState, pages:stripStaleFrontmatterKeys, pages:markPagesExtractedBatch, pages:markPagesAttendanceBlocked, pages:setPageEmbeddingSignature, pages:setChunkerVersion, pages:writeTextProjectionSeal, pages:sealImportedPage, pages:revertToVersion, pages:setEmotionalWeightBatch, pages:invalidateWithdrawnPages, pages:createSegmentedPageShell, pages:sealSegmentedPage, pages:flipBodyGeneration, links:removeLinksByPagesAndSource, links:replaceDerivedLinks, links:replaceDerivedLinksBatch. A write that touches several tables is counted under its first table only, so the side effects of deletePages, purgeDeletedPages and updateSlug (aliases, open loops, owner-only marks, fact withdrawals) land under pages:* keys, and a type's line above reads only the writes whose first table it is.

   Named loss: raw SQL statements and typed members outside the write map are counted under the first table they write, named, not verified: timeline_entries, takes, fact_withdrawals and sources (their lines above); the side tables wanted_links, link_transitions, page_retrievals, mention_index_status, page_mention_state and memory_proposals; the process bookkeeping tables persistence_effects, persistence_requests, persistence_counters, persistence_consumers, op_checkpoints, op_checkpoint_paths, sync_notifier_leases, sync_notifier_sources, sync_wanted_markers, session_context_state and write_gate_receipts; and a typed member that only sets transaction settings or takes locks, under no_row: and its name (no_row:declarePersistence); a raw statement that writes no row is not sampled. A raw statement the parser cannot read stays raw_sql, and a typed member with no known statements is counted under unmapped: and its name.

   **A pending marker.** If the command cannot make a session's owed record durable (a full disk, an I/O error), it keeps the exact record in memory, retries it (every 0.1 s at first, slowing to every 5 s) until the disk takes it, whatever the worker does, and at once leaves a marker, `write-pending.<session>.json`, in the shadow state directory (a hard link to a file that is already there, its directory entry flushed). While a marker exists `gbrain engine shadow status` reads no evidence (`pending_markers` names the path, and the swap check's criterion 5 says so with the step below); the marker stops orphan booking, settled-credit pruning and the removal of that session's owed file (samples already delivered are still settled as usual, and status stays blocked), and every removal of an owed file re-reads the record and the marker under the tally lock first. Publishing the record and removing the marker both take the tally lock, and the command removes the marker itself only once the full record is on disk (not necessarily in the same lock hold), and the next shadow worker books what the record says was never settled as `uncomparable` (`receipt_orphaned`, or capability_missing `receipt_orphaned_nonqualifying` for the part that was not page and link writes, by the record's `owed_qualifying`: a kept record states it like a written one). A sample refused while no worker runs, whose count could not be written either, is kept the same way once an evidence epoch exists (its kind is not known, so each counts as a page and link write); before that, the failed refusal count rides on the next accepted line. A running command clears its own marker, so the operator step is only for a marker left behind by a command that died while it held one: nothing clears that automatically, because no one knows how many samples it still held. **Operator step:** confirm the disk is healthy, then delete the file `write-pending.<session>.json` (in the shadow state directory, the path status prints), then restart shadow. On a managed or owner-operated brain, this step goes through Capy Workflow Improver, never to the brain's owner by hand. Named limits: the hard-link call itself can fail (the record is still kept and retried, but status cannot see it until the disk takes it), and a command killed before its first failed write loses what it had not yet written down (outside a flush window, as above; a kill inside one is booked as a lost window). A write the command makes with no live worker, after the worker exited, or for a session whose record is already kept takes the same lock; a write that cannot get it counts as a failed write (kept and retried), and a write made while a worker runs, in steady state, stays unlocked. Until this fix is in a brain's build, the opt-in swap write check stays closed for any brain whose status path is not covered by a landed fix.
6. Zero `privacy_diverged` events (the field is absent, not zero, while any privacy check of the last 7 days is unsettled, so criterion 6 has no evidence until it settles).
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
9. Zero panics and zero child faults in the shadow.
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
    whose row has no `write_protocol`, or one below this build's (2), was written by an older build that keeps no
    per-session record of write samples, so its lost samples cannot be shown to be recorded: it counts as an unknown
    write path (`legacy_write_writers`). The column is added by an additive migration (nullable, no default, no
    backfill); a brain where it has not run yet cannot read the evidence, so the swap refuses until it has.

<a id="refusals"></a>
## Refusals: `engine_swap_refused`

Every refusal leaves the current engine in charge and writes nothing. The `reason` field names the row.

<a id="managed_storage"></a>
### `managed_storage`

The brain uses managed storage (`persistence_brain.enabled` is true). The Rust engine never holds managed storage, so
the cutover could not carry it and would fail after writes are fenced. This is checked before the refresh journal and
before any readiness criterion, and again after the wait for a settled shadow status, so managed storage turned on
during that wait still refuses. Needs the user's decision: keep the brain on its current engine, or turn managed
storage off for it first. There is no override. A persistence state that is missing or malformed refuses with
`storage_error` instead; it never reads as unmanaged.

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

The fingerprint probe failed: collation or server semantics differ between the engines. Report it; not retried until
the engine or the source host changes.

<a id="folder_rules_unserved"></a>
### `folder_rules_unserved`

The brain has folder rules (`.gbrain/access.yml` in a source, or access rule rows). The Rust engine cannot edit them
yet, so a swapped brain could not change who reads its folders. It lifts by itself in a build whose Rust engine reports
the `access_control` capability; `gbrain engine swap --to rust --plan` then lists no folder-rule blocker.

<a id="remote_access_unserved"></a>
### `remote_access_unserved`

Remote callers use the brain through an active access token, an OAuth client or remote MCP. The swap does not move such a
brain yet. The refusal gives counts only, never a token name or hash. For a brain with an OAuth client the refusal also
stays until the Rust engine keeps refresh-token families.

<a id="brain_in_use"></a>
### `brain_in_use`

Another process holds the brain: a `gbrain serve`, a shadow-serving process or a running command, or (Postgres)
another transaction held the storage-mode row past the 5-second lock timeout. The swap holds the brain for the whole
run. Stop that process, then run the swap again.

<a id="checkpoint_unavailable"></a>
### `checkpoint_unavailable`

This build swaps only a PGLite brain. The recovery checkpoint is a copy of a PGLite data directory, and this build
takes no checkpoint of a Postgres brain, so it writes nothing to one. The brain stays on its engine.

<a id="verification_incomplete"></a>
### `verification_incomplete`

The run could not prove the engines equal or could not finish a state, because the checkpoint did not verify or changed, the
fence could not be put in place, a reconcile failed, the id counters did not pass, or the route probe did not see the
Rust engine. The old engine keeps authority (a failed probe undoes the switch at once), the diagnostics are in the run
record, and `--resume` retries the step, up to three times before you report it.

<a id="swap_not_open"></a>
### `swap_not_open`

The opt-in swap is not open yet. It opens Thu 2026-12-03 00:00 Pacific (2026-12-03T08:00:00Z), after the swap safety
checks are in. Nothing was written. The plan and `--status` still work; run again after the open time.

<a id="swap_build_floor"></a>
### `swap_build_floor`

The shadow evidence was recorded by an adapter build older than the swap floor, or its build record is missing or
unreadable, so it does not carry the swap safety fixes. Nothing was written. Shadow again on a build at or above the
floor for the readiness window, then read the plan again.
