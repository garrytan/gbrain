# Sync unblock runbook (for an operator agent)

A managed catch-up on a live checkout (`gbrain sync --source <id> --no-pull`,
thousands of pages, other agents committing to the brain repo every few
minutes) finishes unattended. A page that moves under the run is held, not
fatal; a dropped database connection is retried, not fatal; a relaunch starts
a new pass that reads the source's level again and admits only what is still
unsettled, so nothing already settled is written twice; in the same process it
re-reads only the database rows that changed since the last pass's read (a company-brain source
keeps its cursor and resumes its frozen manifest). What is left for an
operator is one loop over two commands, and this page is the decision table
behind them.

**Say to your agent:** *"Keep my brain's catch-up moving and tell me only when
a page needs my decision."*

## The loop

```bash
gbrain doctor --only serve_build_drift --json    # first: on a warning, restart serve and workers and stop here
gbrain sync status --source <id> --json          # every N minutes (read-only)
gbrain sync unblock --source <id> --apply --json # when committed_last_10m is 0 and needs_human is false
gbrain sync <next.argv...>                       # the sync unblock (or status) names, with an open episode's inherited options
```

**Say to your agent:** *"Repair the files sync held and get the catch-up
moving again; ask me only about the ones gbrain will not decide by itself."*

0. Check the build. `serve_build_drift` warns when serve or a worker on this
   host runs an older gbrain build than this checkout; restart them with the
   command it prints before anything else, and stop until it reads ok
   ([serve build drift](troubleshooting.md#serve-build-drift)).
1. Read `status`. `state` (`synced` | `resumable` | `blocked`) and `reason`
   say where the source stands. Where the run stands is `convergence` for a
   managed source synced by the live pass (its newest pass: `pass_id`,
   `outcome`, `stop_reason`, `round`, `candidates`, `settled`, `remaining`,
   `classes`, `levels`; see [the pass](#the-pass-outcomes-and-status-reasons)); there
   `run_id`, `cursor`, `rate_pages_per_min` and `eta_seconds` are null because
   no cursor exists. A company-brain source keeps `cursor` (`index/total`, the
   `pinned_target` commit, `last_advance_at`). `committed_last_10m` is the
   signal that data is moving (a live process with a flat pass is not
   progress). `holds` and `last_error` each carry the
   triple below, plus `category` and `public_category`. `oldest_blocker` and
   `recovery` are bounded live probes that need no cursor; when one times out
   the state is `resumable` / `status_unknown`, never `synced`. A plain status
   skips the heavy reads (the terminal-failure summary, the checkpoint blocker
   list, the live cursor list): their fields keep their types, and
   `terminal_failures_read`, `checkpoint_blockers_read` and `cursors_read` say
   `not_read` with the `--detail` command as `fix`. Never read a `not_read`
   field as "none"; run the fix when the step needs it.
   `last_commit` is the commit the source's sync applied through, and `live`
   names the process holding its drain lease (a serve pass, a sync job, a CLI
   sync), with its heartbeat, `progress` and `stalled`; null means nothing is
   syncing it now. `automatic_sync.enabled` is false when the source is
   excluded from automatic sync (`config.syncEnabled=false`): autopilot, the
   freshness loop and `gbrain sync --all` skip it, so nothing syncs it until an
   explicit `gbrain sync --source <id>` runs, and `automatic_sync.fix` previews
   turning it back on (the owner's call). Holds are bounded: `holds_summary` counts every hold by
   code, by state (`needs_human`, `actionable`, `held`) and by `fault_code`
   (the failure a `page_write_failed` hold recorded, which each such hold
   also names), and `holds` lists the first 20, needs-human first. When it
   leaves rows out, `holds_page` names `next_command`; `--detail` pages 100
   at a time, `--hold-state needs_human` lists only the holds a person
   decides, and `--slug <slug>` or `--code <code>` (a hold code or a
   `fault_code`) lists the one hold you are looking for without paging. A `last_error` with
   `superseded` (`by`, `age_seconds`) is history: a later attempt got past
   the phase it failed in, so it drives neither `state` nor `next`.
2. If `needs_human` is false and nothing committed in the last ten minutes,
   run `unblock --apply`: it performs the safe action for every hold that has
   one, refuses the rest by name, and prints the sync to run. For a content
   hold (`invalid_fence`; `frontmatter_slug_conflict` once its lane kind
   ships) the safe action is `repair`: unblock runs the content-repair lane
   (`gbrain repair content`, the same kinds the maintenance run uses) on
   exactly those paths as one bounded apply under the `fences.repair` caps,
   each file bound to the bytes the plan read, and reports every path as
   `repaired`, `held`, `needs_human` or `skipped` with the reason code, the
   location-only receipt (mode, tier, classes, commit state) and the next
   step. `--no-llm` keeps the repairs to their free tiers; `--no-repair`
   refuses every repair-class hold instead, as releases before #6377 did.
3. Run that sync. It re-screens the scheduled files, imports each one that now
   passes and holds again what still fails; the rest of the source is never
   blocked. An unfinished cursor an older release left is retired by the next
   pass: the pass waits for the requests it already admitted, keeps its
   processing options for the episode, and settles the rest from the level.
4. If `needs_human` is true, stop looping and page a person with the slug and
   `human_reason` from `status` (`next.user_message` is written for relay).

`unblock` is idempotent and drops nothing: the only pages it writes are the
hash-bound repairs it prints a receipt for, the only holds it clears are the
ones those repairs import, and refusing is the only way it leaves a file out.
Each refusal names the file, why, and its fix. A hold whose stored repair
state says a person decides (a manual fence reason, a gate rejection, a paid
wait on a setting only the user changes, a recommended page merge) is listed
`needs_human` and never retried until the file changes.

## The triple

Every hold and error has three fields, from one table
(`src/core/persistence/sync-fault-class.ts`):

- `class`: `page` (one entry moved under the sync; the rest of the source is
  fine), `connection` (the database went away for a moment; nothing is recorded
  against the source), `systemic` (the writer, the binding, an approval or
  gbrain itself; a retry alone changes nothing).
- `safe_actions`: what an agent may do on its own, first choice first. `retry`
  reruns the same sync; `retry_when_clean` re-screens a held file once its edit
  is committed; `repair` previews and applies a hash-bound file repair;
  `reconcile` previews two diverged versions; `upgrade` installs a newer gbrain;
  `migrate` applies the pending schema migrations (`gbrain apply-migrations
  --yes`, as the database role that owns the gbrain tables) before the write is
  resubmitted; `none` waits for a person.
- `needs_human`: a person has to choose or act before it clears;
  `human_reason` says what. A page whose safe action failed three times with
  the same code (`attempts`: a re-hold, or a failed `unblock --apply` or
  repair) over at least 24 hours since it was first held is `needs_human`
  whatever its code says, and `human_reason` ends with both numbers. Two holds
  never escalate this way: a `worktree_dirty` file whose uncommitted bytes
  changed in the last 24 hours (someone is still editing it) and a
  `managed_image_sync_unsupported` image (held by design until multimodal
  embedding is on or the image is excluded). Status and unblock re-read a
  `worktree_dirty` file before calling its edit abandoned, so new bytes hand
  it back to the agent. An abandoned edit's fix is `sync unblock --apply`
  behind `next: ask_user`: the person commits or restores the file, then
  unblock finds it clean and schedules it. A repair-class hold is `needs_human` when its stored repair state
  says so: a fence hold the lane marked `manual` (a manual-only reason, a gate
  rejection, a model answer the run does not retry) or `paid` (spend only the
  user raises), and a slug-conflict hold the lane decided a person must settle
  ([`merge_recommended`](write-refusals.md#merge_recommended),
  [`content_repair_needs_human`](write-refusals.md#content_repair_needs_human)).
  A recorded `storage_error` is `connection` and `retry` the first time; when
  two runs in a row stop on the same path with the same code and message
  (`last_error.repeats` 2 or more), it is deterministic, so `last_error` turns
  `needs_human` (class `page`, or `systemic` for a phase path such as
  `<discovery>`) and `human_reason` names the file.

## Decision table

<!-- sync-fault-table:begin (pinned by test/sync-runbook-table.test.ts) -->
| Code | Class | Safe actions | Needs human | Escalate when |
|---|---|---|---|---|
| `worktree_dirty` | page | retry_when_clean | no | 3 failed attempts over 24 h with no edit in the last 24 h: the uncommitted edit is abandoned |
| `concurrent_write` | page | reconcile | yes | always: the file and the database page diverge |
| `file_drift` | page | reconcile | yes | always: importing the file would replace a database version of the page that sync cannot trace to an import of it |
| `preparation_stalled` | page | retry, upgrade | no | 3 failed attempts over 24 h, or writer status names a step that never finishes |
| `write_interrupted` | page | retry | no | 3 failed attempts over 24 h: gbrain sources writer status --source <source> --json (read-only) names the load on the write owner |
| `invalid_fence` | page | repair | no | the fence repair preview offers no plan (a manual reason) |
| `invalid_frontmatter` | page | repair | no | the repair preview needs an interpretation (--include-ambiguous) |
| `frontmatter_slug_conflict` | page | repair | no | the lane recorded why it could not decide |
| `rename_held` | page | repair | no | the repair preview needs an interpretation |
| `file_too_large` | page | none | yes | always |
| `content_rejected` | page | none | yes | always |
| `parser_regression` | page | upgrade | yes | always: a gbrain bug |
| `frontmatter_alias_limit` | page | none | yes | always: only an edit to the file or its removal clears it |
| `managed_image_sync_unsupported` | page | none | no | never: images stay held while multimodal embedding is off |
| `purged_content` | page | none | yes | always: only the owner clears a purge tombstone |
| `write_gate_rejected` | page | none | yes | always: write_gate.external_mode=reject is the user's setting |
| `legacy_slug_conflict` | page | none | yes | always: only a person decides which legacy page the file takes over |
| `settle_mismatch` | page | none | yes | always: the pass cannot tell why the path does not settle |
| `freeze_page_body_segmented` | page | upgrade | yes | always: a sync path read a page stored in segments whole |
| `freeze_page_body_rows_unreadable` | page | repair | yes | always: the page's segment rows do not cover its stored body, so no sync can read it |
| `page_write_failed` | page | upgrade | yes | always: the writer cannot place the failure |
| `file_unreadable` | page | none | yes | always: only a change to the checkout makes the file readable |
| `tag_too_long` | page | none | yes | always: only an edit to the file clears it |
| `slug_too_long` | page | none | yes | always: only a move or rename of the file clears it |
| `visibility_noncanonical` | page | none | yes | always: only an edit to the file clears it |
| `readers_noncanonical` | page | none | yes | always: only an edit to the file clears it |
| `content_null_bytes` | page | none | yes | always: only an edit to the file or its removal clears it |
| `content_filter_owned` | page | none | yes | always: sync never runs the filter that would turn the file into text |
| `git_object_missing` | page | none | yes | always: only restoring the Git object clears it |
| `path_not_utf8` | page | none | yes | always: only renaming the file clears it |
| `origin_conflict` | page | repair | no | the hold carries a reason (the pages differ, ids conflict or none is the page the path names), or the heal is off |
| `rename_identity_unreadable` | page | none | yes | always: the file title or id holds characters the database cannot compare |
| `rename_reconcile_failed` | page | none | yes | always: the old page may be a duplicate |
| `file_drift_unknown` | page | reconcile | yes | always: the file and the page differ and no import record says which changed |
| `file_drift_mirror_database_only` | page | none | no | never: the page stays live and database-only because gbrain never writes a read-only mirror |
| `mirror_keep_deleted` | page | none | no | never: the user kept the deletion; a new upstream edit of the file or a restore asks again |
| `origin_conflict_decision` | page | none | yes | always: the pages differ, their ids conflict or none is the page the path names |
| `page_identity_decision` | page | none | yes | always: only a person decides which page the file is |
| `absent_from_worktree` | page | none | yes | always: only a person decides whether the file comes back or its deletion is committed |
| `unsupported_path` | page | none | yes | always: only a rename makes the name a page path |
| `revision_conflict` | page | retry | no | the same path fails again after a rerun |
| `page_identity_changed` | page | retry | no | the same path fails again after a rerun |
| `pinned_git_worktree_conflict` | page | retry | no | the same path fails again after a rerun |
| `source_changed` | page | retry | no | the same path fails again after a rerun |
| `pending_import` | page | retry | no | the same path refuses again after a sync imported its file |
| `raw_file_changed` | page | retry | no | the same path fails again after a rerun re-freezes it |
| `file_database_drift` | page | reconcile | yes | always: the file and the database page diverge |
| `canonical_file_missing` | page | repair | yes | always: no sync can import a file that is not there |
| `source_binding_changed` | systemic | none | yes | always: the source or its checkout binding moved |
| `unsafe_file_target` | systemic | none | yes | always: the file target resolves outside its source |
| `cancelled` | page | retry | no | the same group is cancelled again after a rerun |
| `knock_on` | page | retry | no | never: superseded; an older gbrain cancelled this page for another page's failure and a plain sync re-freezes it |
| `run_replaced` | page | retry | no | never: another run of the source superseded this one and covers its pages |
| `outside_fence` | systemic | none | yes | always: a request published outside the cursor that admitted it |
| `knock_on_exhausted` | page | retry | no | never: superseded; a plain sync resumes the entry an older gbrain stopped on |
| `sync_incomplete` | page | retry | no | never: an unfinished cursor resumes with the same command |
| `connection_lost` | connection | retry | no | three reruns in a row end connection_lost (the database is unreachable from this host) |
| `database_contention` | connection | retry | no | three reruns in a row stop on it |
| `write_capacity` | connection | retry | no | writer status shows the cap held by requests that never settle |
| `write_capacity_backpressure` | connection | retry | no | reason lifetime_ids (request ids never free, so only the host raise lifts it), or the pause outlasts a day |
| `capacity_paused` | connection | retry | no | reason lifetime_ids (only the host raise resumes it), or the same pause after the raise |
| `sync_drain_lease_held` | connection | retry | no | never: a holder that stops committing ends the run drain_stalled instead |
| `storage_error` | connection | retry | no | the same error after a rerun (then it is not a dropped connection) |
| `graduation_in_progress` | connection | retry | no | gbrain migrate --status --json reports no running move and the fence still refuses |
| `preparation_systemic` | systemic | upgrade, retry | yes | always |
| `drain_stalled` | systemic | none | yes | always |
| `recovery_required` | systemic | none | yes | always |
| `owner_marker_missing` | systemic | none | yes | always |
| `owner_unavailable` | systemic | none | yes | always |
| `writer_coordinator_required` | systemic | none | yes | always |
| `permission_denied` | systemic | none | yes | always |
| `connection_inherited_read_only` | systemic | none | yes | always: only the database operator clears read-only server state |
| `write_quota_exhausted` | systemic | none | yes | always |
| `write_quota_insufficient` | systemic | none | yes | always |
| `plan_stale` | systemic | none | yes | always |
| `slug_root_mode_mismatch` | systemic | none | yes | always: the two modes give different slugs |
| `invalid_params` | systemic | none | yes | always |
| `cursor_incarnation_retired` | systemic | repair | no | the repair preview lists nothing to retire, or the same code returns after the apply |
<!-- sync-fault-table:end -->

A `cancelled` error whose group was released by a lane fault (`lock_timeout`
or `statement_timeout` on a parallel publish lane) also carries that fault as
`last_error.detail`, and the cancelled rows keep it as their `blocked_reason`
(`lane_lock_timeout`, `lane_statement_timeout`) and in the cancel message.
The verdict is the same retry; the detail says the database, not the page,
ended the group.

Each page of a sync has its own fate (#6712): a page that does not commit is
held, retried or stops the run on its own, and the pages admitted after it
still publish and are counted from their own receipts. No page is cancelled
for another page's failure, and two changes of one page (a delete and an
import of one slug, say) are never published in the same group: the later
one waits for the earlier one, and is held behind it (`blocked_on`) when the
earlier one is held. A file that changed after its request was admitted
(`source_changed`) is retried after the manifest's last entry, at most three
times, then held `worktree_dirty`. A transport fault re-freezes the entry in
place; a systemic stop is re-frozen in place by the next plain sync, at most
three times in a row, and once that bound is spent the next plain sync
resets it and tries again.

A `knock_on` or `knock_on_exhausted` error was written by an older gbrain
(a page cancelled only because another page of its sync did not commit, or
the stop that bounded re-freezing them). Both are superseded: the next plain
sync re-freezes the entry under a fresh request; act on `root_cause` if it
fails again. A cursor refusal is classified by its recorded cause:
`run_replaced` (another run of the source took over; nothing to do) or
`outside_fence` (a request was not the entry its cursor held: a person stops
the extra drain and reports it); an older build's `window_dropped` reads as
a knock-on. A checkpoint refused by a receipt at an index the cursor passed
without a commit is re-assessed on every resume and commits without
rediscovering the manifest; one a receipt still blocks is rediscovered by
the next plain sync.

An unknown code is systemic and human: `gbrain errors <code>` explains it
offline, `gbrain doctor --json` says what the brain thinks.

## What each class means on the ground

### Page

One entry of the manifest moved while the run was somewhere else. The run held
it and kept going; the receipt lists the hold (`held`, `held_count`) and
`gbrain sources status <id>` names each file with its fix.

- `worktree_dirty`: uncommitted working-tree bytes that match neither the
  pinned commit nor the page, so sync did not overwrite them. Whoever edits that
  file (an agent writing to the checkout) commits it; `unblock --apply`
  re-screens it once `git status` is clean for it. Bytes committed at HEAD past
  the pinned target are not a conflict: sync imports them as HEAD has them.
- `concurrent_write`: the Git file and the database page both changed (a
  `remember`, an edit through MCP, a restore). Neither was overwritten; a
  person chooses with `gbrain sources reconcile <id> <slug> --preview`, then
  `gbrain sources retry-held <id>` and the sync.
- `preparation_stalled`: the write owner, not the file, stalled;
  `gbrain sources writer status --source <id> --json` names the step.
  `unblock --apply` schedules the re-screen.
- `write_interrupted`: the database ended the file's statements (SQLSTATE
  57014, a statement timeout or cancel) at every attempt, so the file is held
  and the rest of the source syncs. Writer status names the load on the write
  owner; reduce it, then `gbrain sources retry-held <id>` (or
  `unblock --apply`) and the same sync.
- `invalid_fence` and `frontmatter_slug_conflict`: the content-repair lane
  clears them. Managed sync drops a `slug:` line naming no page or file
  (#6865). `unblock --apply` runs it on the held paths now; the maintenance
  run's `fence_repair` and `content_repair` phases run it by themselves;
  `gbrain repair content --source <id>` previews it. A hold the lane will not
  decide is `needs_human` with the paragraph in `human_reason`
  ([held files](repair.md#held-files)).
- `file_drift` on a read-only mirror: the held pages settle together with
  one approval. Preview the whole class and approve its hash
  ([whole class](repair.md#whole-class)); a page the preview lists as
  `kept_newer_page` or `kept_protected_parts` stays held for a person.
- `file_drift_mirror_database_only`: on a read-only mirror
  (`gbrain sources mirror-readonly <id>`) a file gone upstream whose page was
  edited in gbrain stays held and its page stays live and database-only, since
  gbrain never writes the mirror. These holds never block the pass and are not
  re-screened every sync; the run and `sync status` report them as `carried`
  (class, count, a sample and the preview that lists them).
- `mirror_keep_deleted`: on a read-only mirror the user kept the deletion of
  a page whose file the upstream edited
  ([keep it deleted](repair.md#mirror-keep-deleted)). The hold stays, decided:
  it never blocks the pass, needs nobody, and the run and `sync status` report
  it `carried` with this class. Nothing to unblock; a new upstream edit of the
  file or `gbrain restore` makes it ask again.
- A symlink whose target does not exist is not a page: sync skips it and
  counts it (`skipped.symlink_dangling`) instead of holding it as unreadable,
  and releases an unreadable hold an older release wrote for it. A dangling
  link at the path of a live page stays held, so the page is never deleted,
  and so does a committed file whose working copy alone was replaced by a
  dangling link.
- The other repair codes (`invalid_frontmatter`, `rename_held`) stay
  consent-gated: unblock refuses them with the frontmatter repair preview to
  run ([held files](write-refusals.md#held-files-and-content-refusals)).
- `revision_conflict`, `page_identity_changed`, `pinned_git_worktree_conflict`
  as a `last_error` come from a run on an older release; this release holds
  them. Rerun the plain sync: the stopped entry converts in place, the
  manifest is not re-frozen. A `revision_conflict` or `cancelled` error with
  `detail: knock_on` needs no flag: the next plain sync re-freezes the entry
  (act on `root_cause` instead).

### Connection

The database went away under the run. The drain reconnects and retries after
5, 15 and 45 seconds; a drop that then moves data is a non-event. Three drops
in a row with no page committed between them stop the drain
`connection_lost`; nothing is recorded against the source, and the same
command resumes at the stored cursor. If it keeps happening, the database or
pooler is the problem (`gbrain doctor --json`), not the sync.

### Systemic

A retry alone changes nothing: the write owner is wedged
(`preparation_systemic`, `drain_stalled`), the source binding changed, a
company-brain approval drifted (`plan_stale`), or the principal may not sync.
Page a person with `human_reason`; the fix is on the brain host.

`slug_root_mode_mismatch` is the one systemic code that is a choice, not a
repair: a source in a subdirectory of its repository pins one
`slug_root_mode`, the run used the other, and the two give different slugs.
Ask the user which mode the source keeps. Restoring the pin to the run's mode
lets the next plain `gbrain sync --no-pull --source <id>` finish (the refused
checkpoint is retried by itself); keeping the new pin takes
`gbrain repair managed-sync-orphans --source <id>` (it lists the cursor as
`slug_mode_refused`; preview, then `--apply --expect <hash>`), after which the
next sync discovers the source again under the kept pin. No sync retries that
checkpoint by itself. The pages the refused run wrote keep their old slugs
beside the new ones. A source rooted at its
repository root never gets this code: both modes give it the same slugs, and
a checkpoint an older release refused there as `revision_conflict` finishes on
the next plain sync.

## Why the manifest is not re-frozen any more

This section is about company-brain sources and legacy cursors, the only
runs that still freeze a manifest; a pass keeps no manifest to lose.

The frozen manifest always lived in the cursor (`op_checkpoints`, op
`managed-sync`). What threw it away was the failure ledger: every run death
wrote a row, and the retry read the row and rediscovered from index 0
(eight to twelve minutes of silence on a 14k-entry source). Page faults are
now holds and connection faults are not recorded, so a relaunch finds
the cursor and resumes it. Only a systemic
failure still writes a ledger row.

When HEAD moved past the pinned target while the run drained, the drain takes
exactly one more pass (an incremental pin..HEAD discovery) so the invocation
ends at HEAD; never a second one, so a live checkout cannot loop.

## A cursor doctor reports that no sync can reach

`sync_incomplete` in the table above resumes with the same command because the
live writer reads its own cursor key. A cursor written under a key nothing
current derives (an older writer identity such as a `legacy_token` principal,
a revoked local writer, a cursor from before sync options were recorded) is
still read by doctor, so `sync_failures` reports it after every green sync.
That is not a page fault and no rerun clears it: preview
`gbrain repair managed-sync-orphans --source <id>`, relay the listed classes
(`no_cursor`, `principal_unadoptable`, `superseded`) and the kept rows, then
apply with the printed `--apply --expect <hash>` once the user agrees. A cursor
with a live pending request is kept; the loop above owns it
([repair guide](repair.md#managed-sync-orphans)).

## Soak counters

`gbrain doctor --json` reports `sync_soak_counters` (info when readable; warns with `details.health: "unknown"` if `op_checkpoints` cannot be read):
how often a person or an agent had to step in, per UTC day for the last seven
days, so a soak can show that sync keeps moving on its own.

- `interventions`: `sync_non_plain` (a `gbrain sync` with a recovery flag such
  as the deprecated `--retry-failed`, `--full`, `--break-lock` or `--skip-failed`; the plain
  scheduler flags `--all`, `--no-pull`, `--hard-deadline`, `--no-embed`,
  `--no-lanes`, `--no-bulk` and `--json` do not count), `repair_apply` (a
  `gbrain repair … --apply` of any kind but file-drift), `unblock_apply`,
  `retry_held` (a `gbrain sources retry-held` without `--dry-run`) and
  `needs_human` (a hold that turned `needs_human`, counted once, by the first
  sync that sees it).
- `content_decisions`: `file_drift_apply` (a `gbrain repair file-drift
  --apply`) and `file_drift_hold` (a `file_drift` hold a sync found). These
  are choices about which version of a page wins, not interventions; a
  `keep_db` prefix reconciles with no decision and counts in neither line.

Each line has one count per kind and a `total`; `by_day` lists both line
totals for each day that recorded anything. Fields are only ever added.

## The pass: outcomes and status reasons

A managed source that is not a company brain syncs by a level-triggered pass:
under the source's drain lease it pins `HEAD`, reads the whole level (the
tree, the index, the pages and their import records) and admits only the
paths that are not settled, in at most four rounds. A pass with nothing
unsettled and nothing in flight stamps `last_commit`. Every plain sync
compares the whole tree with what the database absorbed, so a reset or a lost
run converges on the next plain sync with no flag.

Each round reads the level at the current `HEAD`. A round at a commit its
previous round did not read (another writer committed, or `gbrain sources
refresh` moved `HEAD`) patches that round's pages-and-import-records read,
re-reading only the rows any writer changed since; the tree is patched from
`git diff-tree` and every path is still judged. `convergence.levels`
counts the commits the newest pass read (`heads`) and how many of its rounds
read the pages whole or patched the previous read (`whole`, `patched`).

When a writer never pauses, every round finds new commits to import. So the
last round, when `HEAD` has moved past the newest round that finished its
imports, first reads that round's commit again. If every path of that read is
settled and no write of the source is open, the pass checkpoints that older
commit instead of ending `not_converged`. `convergence.stamped_behind`
then names the commit (`commit`) and the `HEAD` the pass saw past it
(`head_seen`), and status reads `pass_unfinished` until the next plain sync
imports the newer commits (a sync at a narrower selection keeps the marker). Until then the next pass reads the whole level
(never idle, even with a `HEAD` reset to the checkpointed commit), and under
`sync.admission=classify_only` it reads `admission_paused`, never up to
date.

An update that changes how files are read makes sync read unchanged files
again. A pass does that after its checkpoint, so new commits never wait for it:
`convergence.reread` counts the files the newest pass read again (`done`) and
left to later syncs (`left`). `gbrain sync --full` reads them all in one run.

| Status `reason` | `state` | What it means | `next` |
|---|---|---|---|
| `pass_unfinished` | resumable | The newest pass is open or stopped at a deadline, or it checkpointed a commit older than `HEAD` while other writers kept committing (`convergence.stamped_behind`). | The plain sync (`resume_argv`); safe to loop. |
| `pass_interrupted` | resumable | The newest pass is open but no process holds the source's drain lease: its process was killed or crashed (an out-of-memory guard, a timeout) before it ended the pass, so nothing recorded a failure. `live` is null and `interrupted` names the pass, its last write and, when the lock row outlived the process, the holder and the pages it committed. Doctor `managed_sync_blocked` lists it as `pass_interrupted` (warn, then fail after an hour). | The plain sync; if that pass stops the same way, the reason becomes `pass_abandoned`. |
| `pass_terminated` | resumable | A SIGTERM or SIGHUP (an outer `timeout`, a supervisor stop, a closed terminal) reached `gbrain sync` during a managed pass, and the pass recorded its stop (`stop_reason: terminated`, drain stop `terminated`) before the run exited 143 (129 for SIGHUP). A second signal, or a run still saving the pass 3 s after the handler starts, exits as before and leaves the row open (`pass_interrupted`); a run that saved the pass but is still printing its result then exits without it, and the row reads `pass_terminated`. On PGLite the handler can start tens of seconds after the signal, as it already did before, so a supervisor that kills the process before then leaves the row open the same way; that pass reads `pass_interrupted` and the plain sync resumes it. Ctrl-C still records `timeout` and exits 0, and a sync job inside `jobs work` keeps the worker's own shutdown. | The plain sync; if that pass is stopped the same way before it saves work, the reason becomes `pass_abandoned`. |
| `pass_abandoned` | blocked | Two passes in a row never ended, were stopped by a termination signal, or ended on the same kind of transient stop, and neither saved work before it stopped. A pass saved work when it committed a page, held a path it had not held before, or re-checked a held path and cleared that hold's re-check trigger (the hold is no longer due, and a `file_drift` hold names the page's current revision); saved work moved the source, so it resets the count. A pass that only reported progress does not count, nor does one that only re-held a page edited again before it (the hold is marked `basis_moved`), re-held a path with the same code and bytes only because `sync unblock` or `sources retry-held` asked (`retry_only`; a retry whose re-check changed the hold's code or file bytes restarts the hold, so that pass still counts once), or brought a transient hold to its attempt cap. So passes that only re-hold a page edited again before each of them still end `pass_abandoned`, and from that page's third hold `sync status` reports `needs_human: true` with the page's decision. Passes stop this way when the drain stopped them for making no progress, their process was killed, or each hit a statement timeout, a lost connection or write back-pressure (#7982). The newest open pass counts once no process holds the source's drain lease (#7596; a reader without the lease read counts it once its row has not moved for 5 minutes). | `gbrain doctor --json` and a report with the gbrain version and the newest run's `drain.stall`; another plain sync is likely to stop the same way. |
| `not_converged` | resumable | The pass used its four rounds while another writer kept changing the level. Everything it admitted stands. | The plain sync; after three such passes in a row `next` is `gbrain doctor --json` and a report, because another sync will not change it. |
| `settle_mismatch` | resumable | A path keeps settling without reading settled. The next pass re-admits it once; after three passes at one level it is a `settle_mismatch` hold that needs a person. | The plain sync, then report the hold. |
| `deletes_withheld` | blocked | The pass's deletes crossed the mass-delete threshold (#2828) or an absolute cap (#7130: `sync.max_deletes`, default 500; `sync.max_delete_ratio`, default 0.01 above 50 deletes; per source `<key>.source.<id>`). The record's `trip` names which. A page that moves is not a delete: a renamed file Git matches to its old name, with or without edits, or a file respelled at the same page name, counts only when its new file does not land on that page in the same pass (#13107). Files that arrive in the same sync or a later one don't make the missing ones look few: the deletes stay withheld until the files are back or you allow them. It wrote one withheld record and synced everything else; no per-page hold is written. The sync run itself prints the withheld count, cap and next steps, and `--json` carries `deletes_withheld`. | Ask the user: restore the checkout if it is wrong; when the deletion is intended, raise the cap for that source (`gbrain config set sync.max_deletes.source.<id> <n>`) or run `GBRAIN_ALLOW_MASS_RECONCILE=1 gbrain sync --source <id>` on the brain host. `gbrain sync --source <id> --dry-run --json` lists the set and its hash. When the record's `trip` is `moved_files`, or it has a `moved` count, these are old pages of files that moved and the notes may be in the brain twice: join them first with `gbrain repair moved-pages --source <id>`. While such a record stands, sync deletes a page only when Git shows that its file was deleted and never moved; it keeps the others even when fewer are left than the limits allow. For one the repair can't join because a line changed, add the old lines to the moved file for now, commit, sync and preview again, or delete the old page with `gbrain delete <slug>` when nobody needs its links and history. |
| `admission_paused` | resumable | `sync.admission` is `imports_only` or `classify_only`. | Ask the user to run `gbrain config set sync.admission normal` when the pause is over; it is never lifted automatically. |
| `selection_scoped` | synced | The pass converged at a selection other than the source's configured one (a CLI `--exclude`, say) and did not advance `last_commit`. | None; the next plain sync runs the configured selection. |
| `commits_waiting` | resumable | Nothing else is pending (or only holds that need no person), but the checkout's `HEAD` is past `last_commit`: commits landed that no sync has imported yet. A company-brain source never reads it, because it syncs to its approved revision. | Run `next.argv`, the plain sync, which imports them (while a `gbrain sources refresh` is importing them, `next` is this status read again instead: start no second sync); status reads `synced` once it lands, and it is safe to loop. A script waiting for `state: synced` keeps waiting until a sync runs, so run `next` rather than wait when nothing watches the source (`sync.on_commit` off). |

The run's own JSON (`outcome`, `drain.stop_reason`) adds three stops a status
read never shows as its reason: `grant_scope` (a grant that covers only part of
the source admitted what it can see), `reconcile_host_required` (a remote
caller admitted its one-sided work; holds, markers, keep_db writes and the
stamp need the owner host) and `reconcile_read_incomplete` (a Git listing did
not finish, so the pass wrote nothing). All three end `blocked` with
`tell_user_to_run` or `report`; see
[drain stops](write-refusals.md#managed-sync-drain-stops).

**`sync.admission`** (`normal` | `imports_only` | `classify_only`) is the
owner's brake on what sync writes, brain-wide. `imports_only` admits no
deletes and no keep_db writes (they wait as paused deletes and
`paused_keep_db`), and merges no duplicate page; `classify_only` reads and
classifies and writes only the pass row, and skips the steps after the
import. It is read at the pin and in every group's admission, and a delete
or keep_db write already admitted re-reads it when it publishes, so nothing
destructive lands after the change takes effect (`admission.effective` in
`sync status`). Doctor `sync_admission_restricted` warns while it is not
`normal`.

**Episodes.** A `--full`, a pass that admits under `--no-embed`,
`--no-extract` or `--no-schema-pack`, and a legacy cursor the pass retires
open an episode on the pass row: the selection and the processing opt-outs it
ran with. Later plain syncs inherit those opt-outs
(`convergence.episode.inherited`) until the episode closes, which happens
when a converged pass covers its paths or runs at the configured selection.
There is no command to abandon an episode: the plain sync always finishes
it, and a `--full` continues until every path it covers is settled.

<a id="dry-run-convergence-classes"></a>
## Convergence classes

`convergence.classes` (in `sync status` and in `gbrain sync --dry-run
--json`) counts the paths of the newest round by class, each with an
`action`: who finishes it.

- `none`, nothing to do: `matched` (the page is what the file says),
  `adopt` (the import record is updated to the file without a page write),
  `kept` (the commit no longer has a file that is still on disk, or the page
  is under a declared `storage.db_only` dir, so its page stays), `untracked` (a file on disk the commit does not have, with no
  page), `gone` (no file and no live page), `deleted_same` and `legacy_same` (a page a person deleted whose
  file is unchanged; a page sync deleted because its file was gone is an `import` once the file is back; a file
  `gbrain delete` removed that comes back is held for [`repair file-drift`](repair.md#file-drift-restored)), and `db_ahead` (the page changed in the database and the file
  did not; the sub-labels `pending`, `db_only` and `unproven` are
  informational, and `gbrain repair file-drift --prefer database` writes one
  back to its file if the owner wants it: its preview names any file change
  sync never imported, and its apply asks for the owner's consent). A page
  whose last write was in the file and was undone there (`git restore`) is
  `drift` instead: `--prefer file` takes that write off the page.
- `owner`, sync finishes it by itself: `in_flight` (admitted, not yet
  published), `import`, `reparse` (an unchanged file whose page is imported
  again because its parser or schema pack changed, its origin moved, or an
  open episode covers it and the page is not already current: same blob and
  revision, chunks and text projection current, no hold), `delete`, `keep_db` and `keep_db_pending` (at most 200
  DB-wins writes per pass; the rest wait for the next pass),
  `legacy_unverified` (the legacy sweep checks it), and `paused_keep_db`
  (which waits for the owner's `sync.admission` change, as paused deletes
  do).
- `repair`, a person decides: `held` (by code, with its triple above),
  `drift`, `delete_drift` and `deleted_edited` (two-sided changes, and a file
  `gbrain delete` removed that came back, held `file_drift` with `side` and
  `state`), `dirty` (an uncommitted edit in
  committed mode), `spelling` (files whose names differ only by case or
  separator spelling), and
  `deletes_withheld`.

Dirtiness is read only for candidates: in committed mode the pass reads a
file's working copy (`Dp`) only when the path would otherwise be admitted, so
`dirty` counts only those, and a file whose page already matches its commit
reads `matched` even when its working copy is edited.

## Writes deferred behind a refresh

With `persistence.refresh_barrier` on (off by default), a page write that
arrives while `gbrain sources refresh` drains or merges its worktree is not refused
`worktree_refreshing`: it waits in state `deferred` and the caller gets a
pending receipt. `gbrain sources writer status <id> --json` lists those rows
with `state: "deferred"` in `requests`, and the `queue` entry for
`deferred` carries their count and `oldest_age_ms`. They are not stuck: once
the refresh has recorded its merge, or aborts, they publish in order beside its
import, and one whose file the refresh changed ends `revision_conflict`. A write still waiting
after `persistence.refresh_barrier_max_wait_ms` ends
[`refresh_barrier_expired`](write-refusals.md#refresh_barrier_expired) with
nothing applied: check the refresh, then submit it again with a new request id.
Before downgrading gbrain, `gbrain upgrade --check-downgrade` must exit 0.

## See also

- [`write-refusals.md`](write-refusals.md#held-files-and-content-refusals): every hold code with its recovery.
- [`troubleshooting.md#catch-up-stuck`](troubleshooting.md#catch-up-stuck): the stall branches (a wedged owner).
- [`live-sync.md`](live-sync.md#catching-up-a-large-backlog-on-managed-postgres): running a large catch-up.
- [`AGENT_OPERATOR_v1.md`](../protocol/AGENT_OPERATOR_v1.md): the `fix.next` / `fix.verify` contract every output here follows.
