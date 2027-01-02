# Live Sync: Keep the Index Current

## Goal

Every markdown change in the brain repo is searchable within minutes, automatically, with no manual intervention.

## What the User Gets

Without this: you correct a hallucination in a brain page, but the vector DB
keeps serving the old text because nobody ran `gbrain sync`. Stale search
results erode trust. The brain becomes unreliable.

With this: edits show up in search within minutes. The vector DB stays current
with the brain repo automatically. You never have to remember to run sync.

**Say to your agent:** *"Check whether my latest commit is indexed without starting a blocking sync."*

## Bare `gbrain sync` while autopilot is live

When a healthy `gbrain autopilot` daemon (or a live managed Postgres resident
notifier) is already syncing the brain, running bare `gbrain sync` (with no
`--source`, `--all`, `--foreground`, or other explicit flags; `--json` is
allowed) does **not** start a blocking synchronous full-tree scan or wait on
an active drain lease:

1. It verifies daemon liveness against the lock PID, pause/disable markers, and
   heartbeat staleness threshold (a crashed, paused, disabled, or stale-heartbeat
   daemon fails open and runs the normal synchronous sync).
2. It reads the target source's current `last_commit` against `HEAD`. If
   already up to date, it exits `0` immediately; if behind, it records a
   wanted marker and enqueues or coalesces a single-flight background `sync`
   job for autopilot.
3. Pass `gbrain sync --foreground` to force a synchronous inline run, or scope
   to one source with `gbrain sync --source <id> --no-pull`. Under live
   autopilot, a scoped `--source <id>` without `--foreground` or `--timeout`
   also returns immediately with `drain_lease_held` (after recording a wanted
   marker) if another healthy drainer already holds that source's drain lease.

## Catching up a large backlog on managed Postgres

On a managed brain (managed persistence on, Postgres), every changed file
publishes through its own durable write request, in manifest order. One
command drains the whole backlog:

```bash
gbrain sync --source <id> --no-pull --json
```

A managed source that is not a company brain syncs by a **level-triggered
pass**: under the source's drain lease it pins `HEAD`, compares the whole tree
with what the database absorbed (the pages and their import records) and
admits only the paths that are not settled, in batches of at most 10,000 and
at most four rounds. A pass with nothing unsettled and nothing in flight
stamps `last_commit`. A killed pass loses nothing: the next plain sync reads the
level again and admits only what is still unsettled, so a reset, a lost run or
an out-of-band change converges without a flag. Its progress is the
`convergence` block of `gbrain sync status --json` (`round`, `candidates`,
`settled`, `remaining`, `classes`); the cursor fields there are null. A
company-brain source keeps its cursor and frozen manifest. The pass's status
reasons, `sync.admission`, the mass-delete valve and episodes are in the
[sync unblock runbook](sync-unblock-runbook.md#the-pass-outcomes-and-status-reasons).

Managed sync never pulls: the checkout is fast-forwarded by
`gbrain sources refresh <id>`, never by sync. Sync then catches the index up
to whatever the checkout holds. The CLI implies `--no-pull` on a managed brain
(single source, `--all` and serve-delegated runs alike) and prints one stderr
line naming `gbrain sources refresh <id>`; `--json` stdout stays one document.
An explicit pull through the library or MCP (`sync_brain` with
`no_pull: false`) still refuses with `writer_coordinator_required`.

The run prints one line before the first write and a progress line about
every 10 seconds on stderr:

```
[sync] managed catch-up: 9382 entries frozen, 9382 remaining; publishing in bulk groups (each page keeps its own request).
[sync] 1240/9382 processed (1200 written, 40 waived this run) · 42.1 pages/min · indexing ETA 3h13m
```

When nothing commits for 10 seconds while a write is unfinished, the line names
the stall instead of an ETA: the head write's step, what it waits on, and how
long a preparation is allowed. It reads the head's claim while the pass runs, so
it prints during a stall inside a bulk group too:

```
[sync] 1240/9382 processed · stalled 95s on origin_check (waiting on db) · allowed 2m30s
```

On Postgres the drain publishes in **bulk groups** of up to 16 page imports and
deletes, each admitted with the cursor step that records it and published in one
transaction. Every page still gets its own write request, receipt, attribution
and failure report; if one page fails, the pages before it commit, that page is
reported, and the pages after it are cancelled and re-frozen once it is fixed.
The first group is one or two pages; later groups hold about 5 s of measured
apply time with lanes (2 s while foreground writes are recent), else
`GBRAIN_SYNC_BULK_MAX_TXN_MS` (default 15 s).

Up to 16 groups publish at once in **lanes**, each on its own connection
(`--lanes N`, `--no-lanes`, `sync.lanes` or `GBRAIN_SYNC_LANES`), capped by the
pool: the default pool of 10 runs 6, `GBRAIN_POOL_SIZE=20` runs 16. Lanes apply pages at the same time but commit in file order, so a reader never
sees a later page without the earlier ones. While lanes publish, the drain keeps
freezing and admitting the next groups. A page write goes ahead of
queued groups that do not name its page (lanes finish their groups, then one
group runs between writes); the rollback key `sync.foreground_priority false` restores FIFO (see [config keys](#sync-config-keys)). Groups after a failed page are cancelled ("An earlier
page of the same sync did not commit") and re-frozen once it is fixed. A lock or statement timeout in a lane costs one lane for
the rest of the run.

A lane drain ends with a `[sync] lanes:` line naming what limited it and what
setting, if any, raises it. Turn bulk off with
`--no-bulk` or `GBRAIN_SYNC_BULK=0` (the rollback key `sync.bulk false` still works; see [config keys](#sync-config-keys)). The
final JSON reports `drain.bulk` (`enabled`, `reason` when off, `groups`,
`largest_group`, `admitted_ahead`, and `lanes`: `maximum`, `configured`,
`effective`, `reason` when fewer, `step_down`, `overlapped_groups`,
`fallbacks`, `busy`, `apply_ms_per_page`, `turn_wait_share` and `limited_by`). Finish a drain before downgrading gbrain: an older
version refuses a group this version admitted ahead, and the sync stops there
instead of publishing a page twice. PGLite publishes without network round
trips and does not use bulk groups.

*Written* pages published a change. *Waived* entries needed no write (an
unchanged file, or a delete of a page that is already deleted) and advanced
the cursor without a request. The ETA covers indexing only; embeddings and
extraction queued by the run drain afterwards. Measured throughput by database
distance is in [`internal/docs/eval/managed-sync-catchup.md`](../../internal/docs/eval/managed-sync-catchup.md).

The run ends in exactly one outcome:

| Outcome | Exit | Meaning | What to do |
| --- | --- | --- | --- |
| `synced` | 0 | The pass converged and stamped (a company-brain source: the cursor reached its target). When another writer kept committing, the pass may stamp the newest commit it fully settled instead of `HEAD`; `gbrain sync status` then reads `pass_unfinished` with `convergence.stamped_behind` until the next sync imports the rest. A pass at a selection other than the configured one adds `selection_scoped` and does not advance `last_commit`; after a GBrain update that has files read again, `pass.reread.left` counts the unchanged files later syncs still read; a pass that held files a person must decide adds `held_needs_human` (their count in `held_needs_human`). | Nothing; held files wait on a person (`gbrain sync status --source <id>`). |
| `resumable` | 0 | A deadline, `--timeout` or Ctrl-C stopped it; accepted writes are intact. | Rerun `next.command`; safe in a loop. |
| `resumable` / `terminated` | 143 (129 for SIGHUP) | A SIGTERM or SIGHUP (an outer `timeout`, a supervisor stop, a closed terminal) reached `gbrain sync` during a managed pass, which recorded its stop first; accepted writes are intact. A second signal, or a run still saving the pass 3 s after the handler starts, exits as before and leaves the pass open (`gbrain sync status` reads `pass_interrupted`); a run that saved the pass but is still printing its result then exits without it, and the pass reads `pass_terminated`; on PGLite the handler can start tens of seconds after the signal, so a supervisor that kills the process sooner leaves the pass open the same way. | Rerun `next.command`; either way the plain sync resumes it. |
| `resumable` / `not_converged` | 0 | The pass used its four rounds while another writer kept changing the level; everything it admitted stands. | Rerun `next.command`. After three in a row `next` is a report (`gbrain doctor --json`), not another sync. |
| `resumable` / `admission_paused` | 0 | `sync.admission` is `imports_only` or `classify_only`. | Ask the user; `gbrain config set sync.admission normal` ends the pause. |
| `blocked` / `reconcile_host_required` or `grant_scope` | 1 | A remote caller or a partial grant admitted what it could; the rest (holds, markers, keep_db writes, the stamp) needs the owner host. | Tell the user to run `gbrain sync --source <id> --no-pull` on the brain host. |
| `resumable` / `preparation_abandoned` | 0 | A write this process's own writer holds was still preparing past its allowance (its budget plus 30 s) and cannot be cancelled in-process, so the sync exited to end it; `drain.stall.step` says where. | Rerun `next.command`; safe in a loop. The next pass holds the entry if it stalls again. |
| `blocked` | 1 | A page failed or the writer needs intervention. | Follow `next.why`, then run `next.command`. See [drain stops](write-refusals.md#managed-sync-drain-stops). |
| `blocked` / `drain_stalled` | 1 | The head write made no progress (no commit, no step advance) for the whole window. With a live owner on this host the drain waits until the 600 s ceiling (printing `stalled <N>s on <step>` with the owner's pid and kind meanwhile) and stops with `cause: owner_wedged_here`, the owner `{kind, pid, nonce}` and `retry_after_ms` to the ceiling; a lapsed claim stops at once as `owner_missing`. | Before the ceiling: wait `retry_after_ms`, then rerun `next.command` (`safe_to_loop` is true). Past it, or with a wedged owner: restart the named owner process, `gbrain sources retry-held <id>`, then the same sync. `gbrain sources writer status --source <id> --json` ends the claim in a `next_action` that says which. See [drain stops](write-refusals.md#drain-stalled). |
| `blocked` / `write_capacity` | 1 | Other writers' requests held the sync writer's outstanding-request cap (`persistence.limits.principal_outstanding`) for the whole no-progress window, so no sync write could be admitted; the drain waited and printed `waiting for write capacity (N outstanding of M)` first. Nothing failed; the cursor is intact. | `gbrain sources writer status --source <id> --json`, let the outstanding requests finish or raise the cap, then rerun the same sync. See [drain stops](write-refusals.md#drain-write-capacity). |
| `blocked` / `preparation_systemic` | 1 | Too many writes stalled while preparing in one run (the hold-escalation rule, or five in a row with no commit between), so the run stopped with one diagnostic instead of holding every file. | `gbrain sources writer status --source <id> --json`, fix what it names, then rerun the same sync. Runbook: [catch-up stuck](troubleshooting.md#catch-up-stuck). |

**Say to your agent:** *"Catch up my managed brain's sync backlog and tell me
how long it will take."* or *"My managed sync stopped. Is it safe to rerun?"*

Timing knobs the drain uses:

| Knob | Scope | Default | At expiry |
| --- | --- | --- | --- |
| `--timeout <dur>` | Whole drain (per source under `--all`). Never extended by progress. | none | Stops as `resumable`. |
| `--hard-deadline <dur>` | Whole process, enforced out of band. | none | The drain stops itself about 15 s early as `resumable`; the watchdog stops a hung process. |
| `GBRAIN_SYNC_MAX_RUNTIME_SECONDS` | Whole process, non-interactive runs. Extends while pages keep committing. | 3600 (non-TTY) | Stops only after `GBRAIN_SYNC_STALL_ABORT_SECONDS` without progress. |
| `GBRAIN_SYNC_STALL_ABORT_SECONDS` | Progress window for the deadline above. | 900 | The watchdog stops the run and prints the resume command. |
| No-progress detector | Awaited write and checkout head unchanged (state, blocked reason and the head claim's phase/step; a lease renewal is not a change). A live preparation is allowed its budget plus 30 s. | 30 s and 3 passes; with a live owner on this host, the exit waits for `persistence.preparation_ceiling_ms` | Stops as `blocked` / `drain_stalled` with `stall.step`, `stall.waiting_on`, `stall.cause` and the owner; a live same-host owner is given until the ceiling (`cause: owner_wedged_here`, `retry_after_ms`) unless its heartbeat row reads wedged; a preparation this process owns past its allowance stops as `resumable` / `preparation_abandoned`. The progress line prints `stalled <N>s on <step>` with the owner's pid and kind meanwhile. |
| `persistence.sync_preparation_ms` | One sync member's preparation. | 120000 | The claim is released and retried once; the second expiry finishes the request `preparation_stalled` and the sync holds the file. |
| `persistence.maintenance_preparation_ms` | One maintenance write's preparation (fact-fence adoption, maintenance page writes). | 120000 | As above; a maintenance write gets a terminal `preparation_stalled` receipt (no hold). |
| `persistence.preparation_ceiling_ms` | Hard ceiling for a preparation that ignores cancellation (any kind), from claim start. | 600000 (60000–3600000, at least the largest budget plus 30 s) | The owner frees the root, sets the request's attempts to the limit (its next claim finishes it `preparation_stalled`), and stops claiming once it holds one such stuck preparation (`restart_required` in its log line). |
| `persistence.max_preparation_attempts` | Deadline releases (and reclaims after a kill while preparing) one request may spend. | 2 (1–10) | The next claim finishes it `preparation_stalled` without preparing again. |
| `persistence.max_transient_retries` | Transient interruptions one request is retried after: a statement the database ended with `57014`, or a publication cancelled past `persistence.publication_ceiling_ms`. Lock timeouts, serialization failures, deadlocks and lost connections are never counted. | 5 (0–20) | Each interruption schedules the next claim after 1 s, 2 s, 4 s, 8 s, then 15 s (no claim is held while it waits); the next one past the limit finishes the request `write_interrupted` and the sync holds the file. |
| `preparation_deadlines` write switch (`persistence.preparation_deadlines`, `GBRAIN_PREPARATION_DEADLINES`) | Kill switch for the five keys above and both counters. `remember`, `put_page` and `edit_page` keep their own 30 s budget either way. | on | `gbrain config set persistence.preparation_deadlines false` (or `GBRAIN_PREPARATION_DEADLINES=0`) restores the previous behaviour exactly: no deadline on sync or maintenance writes, no counter, no `preparation_stalled` holds. A running `serve` picks the change up within 5 seconds. |
| Page write wait | One page's (or group's) publication before the drain re-checks. | 30 s inside a drain (5 s, checkpoint 8 s, for a single pass) | The drain re-enters; this is not a stop. |
| `sync` job deadline | A managed `sync` Minions job's drain: its `timeout_ms` (autopilot stamps `max(2 × --interval, 300 s)`), or the queue's wall-clock limit for a job without one, capped at an hour, less a 60 s reserve. `sync.job_drain=false` (or job data `drain: false`) keeps the single pass. | per job | Stops as `resumable` / `deadline`; on a worker-backed brain a stop that is safe to repeat queues one follow-up job (`continuation_job_id`). |
| `GBRAIN_SYNC_BULK_MAX_TXN_MS` (was `sync.bulk_max_txn_ms`, retired in 0.60.266.0) | Target time per bulk group; sizes the next group from the last one's time per page. | 15000 | A smaller next group. |
| `sync.bulk_size` / `GBRAIN_SYNC_BULK_SIZE` | Largest bulk group. | 16 | — |

### Level reuse

A long-running process (the serve, `gbrain sync --watch`) keeps the tree
listing of the commit its last pass read and lists only what changed since
(`git diff-tree`), still judging every path. It also keeps its last
pass's pages-and-import-records read (`I⋈P`), when that pass synced or stopped
resumable, and re-reads in its own snapshot only rows changed since; a round
whose `HEAD` moved since the pass's previous round patches that round's read
the same way. Any doubt reads whole: a new
process, another source, a failed pass, a read older than 10
minutes, a change over a quarter of the tree or source (and over 2,000), counts
that do not add up, a wide transaction-id span, pathspec characters in scope,
or any error. Holds, markers, open work and the Git level are read every round.
Clean probes persist on disk (up to 600,000 per checkout), so a new process
rehashes only files whose stat or tree entry moved. `gbrain config set sync.level_reuse false`
turns all three off.
`GBRAIN_SYNC_LEVEL_REUSE_VERIFY=1` also reads whole and fails the pass on any
difference (tests and the nightly freshness cell).

### Sync beside searches

A `serve` answers requests and runs the sync in one process. While it answers
one, the sync works in stretches of about 5 ms and rests four times as long
after each, so a search is held up little and the sync takes longer. With no
request running, or one that has waited 30 seconds for something else, the
sync runs at full speed. Reading the links of changed and stale pages after a
sync gives way in the same manner; a page save's own links do not wait.

### Sync config keys

`gbrain config` keeps three kinds of `sync.*` keys (`src/core/sync-config-keys.ts`):

- **Tunables** you set and keep: `sync.bulk_size`, `sync.lanes`, `sync.exclude`, `sync.include_hidden`,
  `sync.include_working_tree`, `sync.holds`, `sync.write_through`, `sync.cost_gate_min_usd`, `sync.on_commit`,
  `sync.freshness_target_seconds` ([on-commit sync](on-commit-sync.md)), `sync.metafile_pages`
  ([what gets synced](#what-gets-synced)), `sync.level_reuse` ([level reuse](#level-reuse)).
- **Rollback keys**, the way back a notice or migration promised: `sync.job_drain`, `sync.foreground_priority`,
  `sync.federated_v2`, `sync.waive_batch`, `sync.bulk`. Each one set to `false` restores the earlier behavior, and
  stays honored until at least 2027-01-14 (`CONFIG_ROLLBACK_WINDOWS` in `src/core/wire-skew.ts`). They are not
  tunables: `config set` says so, and no help text or printed fix recommends them.
- **Retired keys**, no longer read since 0.60.266.0, each with an environment variable for the process that syncs
  (the serve when it runs the catch-up, the cron line or the shell):

| Retired key | Replacement | Default |
|---|---|---|
| `sync.bulk_max_txn_ms` | `GBRAIN_SYNC_BULK_MAX_TXN_MS` | 15000 |
| `sync.hold_cap` | `GBRAIN_SYNC_HOLD_CAP` | 500 |
| `sync.hold_escalate_count` | `GBRAIN_SYNC_HOLD_ESCALATE_COUNT` | 50 |
| `sync.hold_escalate_pct` | `GBRAIN_SYNC_HOLD_ESCALATE_PCT` | 5 |
| `sync.parser_regression` | `GBRAIN_SYNC_PARSER_REGRESSION` | hold |
| `sync.knock_on_refreeze_limit`, `sync.knock_on_run_limit` | none (removed with the knock-on re-freeze in 0.60.255.0) | — |

`gbrain config set` of a retired key warns, names the variable and writes nothing. `gbrain config get <key>` prints
the value a sync runs with for a retired or rollback key and, on stderr, where it comes from. `gbrain doctor`
(`sync_config_keys`) reports a retired key still stored on the brain as unapplied.

### One consumer per host

Every gbrain process that waits on a managed write starts a *persistence
consumer*, the loop that claims queued writes and publishes them: `gbrain serve`,
the sync CLI, the jobs worker (its adoption writes), autopilot and the MCP server
all qualify. Two full consumers on one host claim the same roots, and every
`preparing` wedge observed so far had at least two alive. On Postgres, gbrain
therefore prefers one full consumer per host:

- A `gbrain serve` always runs a full consumer. Every other resident kind
  (`sync`, `jobs`, `autopilot`, `mcp`) probes the `persistence_consumers`
  heartbeat table when it starts and on every tick: while a live, full,
  not-wedged consumer of this host exists, the process runs *waiter-only* (it
  submits writes and waits on their receipts, claims nothing, writes no row) and
  promotes itself to a full consumer when that owner's row lapses (60 s without
  renewal), reads wedged (`restart_required`, or a root barrier older than the
  ceiling) or stops being full. An owner that stops cleanly deletes its row,
  which usually means a restart, so the waiter keeps deferring for 30 s
  (`reason=owner_restarting`), adopts a successor that registers in that time
  with no promotion (`reason=owner_replaced`), and promotes only if none does.
  A consumer promoted this way drains back to waiter-only once the owner has been
  live and healthy for three ticks. While the operator's autopilot pause
  (`gbrain autopilot pause`) is on, autopilot and the jobs worker never promote,
  and one that starts while no consumer is live, or whose probe the database
  cannot answer, waits instead of consuming: they
  log `reason=held_by_pause` once and claim nothing until the pause clears.
- Short-lived foreground commands (`put`, `import`, `dream`, `cycle`,
  `sources`, `cli`) keep their own consumer for the life of their write, because
  the owner's wake is in-process only and a waiter-only `gbrain put` would often
  return `writer_pending`.
- An idle `gbrain jobs work` on Postgres starts its consumer at boot (#7002), so
  it takes over queued writes when the host's `serve` stops.
- This is a preference, not a fenced role. Two processes that start within one
  heartbeat of each other can both start full, and a sync CLI that took its
  consumer before the `serve` started keeps it for that run; doctor reports the
  overlap as `two_consumers_on_host` until one of them exits. An older `serve`
  writes no heartbeat row, so a new CLI beside it starts full and says so on its
  start line (`owner row missing: older serve or no serve; running own consumer`);
  doctor lists such owners under `consumers_without_heartbeat`.
- PGLite is unchanged: its single-writer lock already allows one process, and a
  sync beside a live `serve` delegates the run to it over the IPC socket.

The managed catch-up on Postgres follows the same rule: `gbrain sync` beside a
live `serve` hands the drain to the serve (the serve-delegated sync family,
`sync_start` / `sync_status` / `sync_abort`, with the CLI's own verified writer
registration so grants and revocations still apply) and prints progress from
`sync_status`; the serve's consumer publishes, and only its pid appears in the
members' `claim_phase.owner`.

Two switches restore the previous behavior:

| Switch | Scope | Effect |
| --- | --- | --- |
| `gbrain sync --no-delegate` (or `GBRAIN_SYNC_NO_DELEGATE=1`) | One run, either engine | The run keeps its own full consumer and publishes itself. On PGLite it also opts out of delegating to a live `serve` (the run then fails fast if a live serve holds the brain). |
| `persistence.single_consumer` (`gbrain config set persistence.single_consumer false`, or `GBRAIN_SINGLE_CONSUMER=0`) | Brain-wide | Every process keeps its own consumer, as before the preference; a supervisor running several gbrain processes restores the old behavior in one place. `two_consumers_on_host` then describes the configured behavior. A running `serve` picks the change up within 5 seconds. |

When no live full resident consumer exists, or the probe cannot be answered
(one log line), the process behaves as before. `gbrain sources writer status
--json` lists the consumers alive on this host under `host.consumers` (pid,
kind, mode, age, pool), and `gbrain doctor` warns `two_consumers_on_host`
only for two resident kinds both alive for longer than 30 s.

Two more tips:

- **Run the catch-up near the database.** Each page costs several database
  round trips, so a host in the database's region drains far faster than a
  laptop across the internet.
- **Triage.** `gbrain sources writer status <id>` shows the oldest unfinished
  request and why it waits. `gbrain doctor` reports a managed cursor's
  remaining entries and ETA from any process.

A shell loop around `gbrain sync --source <id> --no-pull` until it prints
`synced` also works; each run drains as far as its deadline allows.

## Implementation

### Prerequisite: a reachable direct connection

GBrain is tuned for the Supabase **Transaction pooler** (port 6543): it
auto-disables prepared statements there and routes `engine.transaction()`
(migrations, DDL, sync imports) to a derived **direct** connection
(`db.<ref>.supabase.co:5432`). That direct host is IPv6-only, so on an
IPv4-only host it is unreachable. When that happens gbrain falls back to
the pooler automatically (one stderr warning, then single-pool mode for the
rest of the process) — but the pooler's ~2-min statement timeout can truncate
very long migrations or bulk imports.

Fix: make the direct connection reachable over IPv4. For the host brain, set
`GBRAIN_DIRECT_DATABASE_URL` to the **Session pooler** string (port 5432 on the
`pooler.supabase.com` host, IPv4), or enable Supabase's IPv4 add-on. Mounted
brains ignore that variable: use the mount's own reachable session URL, or
enable the add-on.
`GBRAIN_DISABLE_DIRECT_POOL=1` skips the direct pool (and the fallback warning)
entirely. Verify by running `gbrain sync` and checking that the page count in
`gbrain stats` matches the syncable file count in the repo.

### The Primitives

Register your repo once with `gbrain sources add <id> --path ~/brain`, then chain sync + embed:

```bash
gbrain sync --source <id> && gbrain embed --stale
```

- `gbrain sync --source <id>` (or `--repo <path>` for a registered source) --
  one-shot incremental sync via `git diff`. **Commit-driven:** it imports
  *committed* changes and reports uncommitted edits as drift (see Tricky Spot 7).
  Changesets <= 100 files embed inline unless the non-interactive cost gate
  auto-defers them to a capped `embed-backfill` job; see [spend controls](../operations/spend-controls.md).
- `gbrain embed --stale` -- backfills unembedded chunks after large or `--no-embed`
  syncs. Keyless installs (`--no-embedding`) exit 0 with a stderr note so the
  chain stays safe in cron; explicit embed targets still exit 1 keyless.
- `gbrain sync --watch --source <id>` -- foreground polling loop (every 60s,
  `--interval N`). Exits after 5 consecutive failures; run under a supervisor or
  pair with cron.

### Approach 1: Cron Job (recommended)

Run every 5-30 minutes: `gbrain sync --source <id> && gbrain embed --stale`.

**OpenClaw:** schedule `*/15 * * * *` with `gbrain sync --source <id> && gbrain embed --stale`;
if sync reports an unreachable host or timeout, follow
[the direct connection prerequisites](#prerequisite-a-reachable-direct-connection)
for the selected brain.

**Hermes:**
```
/cron add "*/15 * * * *" "Run gbrain sync --source <id> && gbrain embed --stale. Log the result." --name "gbrain-auto-sync"
```

### Approach 2: Long-Lived Watcher

Run `gbrain sync --watch --source <id>` under a restarting supervisor and pair
with cron (exits after 5 consecutive failures).

### Autopilot and the jobs worker

The autopilot daemon is HEAD-driven and an idle `gbrain jobs work` wakes on a queued sync; see
[on-commit-sync.md](on-commit-sync.md#autopilot-and-the-jobs-worker).

### Approach 3: Git Hook / Webhook

- **GitHub webhook:** call `gbrain sync --source <id> && gbrain embed --stale` after
  verifying `X-Hub-Signature-256`.
- **Git post-receive hook:** run the same command when the repo is local.

### What Gets Synced

Sync only indexes "syncable" markdown files. These are excluded by design:
- Hidden paths (`.git/`, `.raw/`, etc.) and vendored/generated trees
  (`node_modules/`, `dist/`, `build/`, `venv/`)
- Retired and staging underscore-prefixed paths under `atoms/` (`atoms/_culled/`,
  `atoms/_merged/`, `atoms/_review/`, `atoms/_extraction-*`, and nested
  `atoms/**/_*`); excluding them skips new imports without deleting already-indexed
  pages or files on disk
- Meta files: `README.md`, `index.md`, `schema.md`, `log.md`, `RESOLVER.md` at any depth
  (and `AGENTS.md`, `CLAUDE.md` at the source root), unless the file is a typed page (below)

A meta-named file below the source root whose frontmatter has a `type:` or
`title:` (for example `projects/acme-example/index.md` starting with
`---\ntype: project\n---`) is an ordinary page: incremental sync, `sync --full`,
the bulk import and managed sync all import it, edits refresh it and deleting
the file soft-deletes its page. A bare one (no frontmatter, or neither key) and
every meta file at the source root stay skipped, and a page an older gbrain
indexed at such a path is kept (#1433). This is `sync.metafile_pages`:
`typed` (the default) or `off`, which skips every meta file as before
(`gbrain config set sync.metafile_pages off`). The first sync after the upgrade,
or after setting it back to `typed`, imports the typed files already in the
tree once; it deletes or rewrites nothing else. A meta file whose frontmatter
`slug:` names another page (`slug: projects/acme-example`, or the bare
`slug: acme-example`, in `projects/acme-example/index.md`) stays skipped, since the slug conflicts with
its path; remove the `slug:` line to make it a page (#7341).

To keep folders out on every sync, set `sync.exclude` to one value, a list
separated by commas: `gbrain config set sync.exclude 'private/,drafts/**'`.
Paths start at the source's root, so `private/`, `/private/` and `./private/**`
mean the same folder, and a JSON list (`["private/","drafts/"]`) works too. Pages
imported before you excluded their folder stay in the brain and are no longer
updated; delete the ones you don't want with `gbrain delete <slug>`.

A dot-directory you deliberately keep content in (say `.decisions/`) or a
retired/staging path under `atoms/` (say `atoms/_culled/**`) can be
waived back in with `--include-hidden '<glob>'` on `gbrain sync` — the glob
names exactly which hidden paths to admit
(`gbrain sync --include-hidden '.decisions/**'`); everything else hidden
stays pruned, and vendored/generated exclusions are never waived. The flag
scopes a single sync invocation and cannot combine with `--all`; to make the
waiver hold on every path — `sync --all`, autopilot, the dream cycle — persist
it as the `sync.include_hidden` config key (globs separated by commas; a
trailing `/` means the whole subtree). Unset admits nothing, and a per-call
flag unions with the persisted list rather than replacing it. One remaining
bound: for dot-directories, neither form reaches a non-git directory's
filesystem-walk import fallback (every git-tracked source, the normal case, is
covered; retired `atoms/**/_*` paths honor `includeHidden` on both routes).

**Say to your agent:** *"index my repo's .github folder on every sync"* — your
agent runs `gbrain config set sync.include_hidden '.github/'`.

Everything else is ordinary synced content — including `ops/` (the bundled
daily-task-manager skill files its canonical page under `ops/tasks`).

### Renaming a page

A page's slug is its file path, so a rename is a file move (#5915). In the
source's checkout, `git mv old/path.md new/path.md`, commit, and run
`gbrain sync --source <id>` (`--no-pull` on a managed source). Sync pairs the
vanished origin with the new file through the page's own origin and
`frontmatter.id`, so the move is imported onto the same page row: its links,
facts, timeline and version history survive, and nothing is deleted and
re-created. On a managed source the import is prepared against the moved page
and refuses `revision_conflict` if that page changed after the sync admitted
it; the Git projection is the sync's own commit. Keep `frontmatter.id` as it
is; a changed id is a different page.

A file renamed onto the name of a page that is already there takes along what
hangs on its old page: facts, takes, links, open loops, saved versions and the
rest go to the page that stays (#13241). That includes a file moved over another
page's own file, when its content is unchanged. Nothing moves when the two pages
have different readers (`access_differs`). On a managed source nothing moves
either when sync did not import the file at the new name, for example because it
holds it (`target_not_imported`), or when more than one file or old page has that
text (`several_files`). The old page then keeps its records past the cleanup, and
the pair is listed under `identity_downgrades` with that reason.

When the file is renamed back, the records go home with it. After a `git revert`,
which brings both files back, they stay on the page they joined, and the sync
says so once (`page_back_without_records`).

Git reports a move that also changed the file as a similarity guess (`R087`),
and two template-shaped files moved in one commit can be paired the wrong way
round (#6729). So sync keeps the page identity across an inexact rename only
when the files confirm it: both carry the same `frontmatter.id` and no other
file or page shares it, or neither carries an id and they share a `slug:` line
or title that no other file in the source uses. The title is the one the page
row gets: the frontmatter `title:`, else the body's first `# Heading` (never
the filename), and the old side counts as the title the brain stores for that
page now. An exact move (`R100`) needs no signal. Any other pair is imported as a delete plus an add: the new file
starts a fresh page, and the old page keeps its facts, links and aliases on
its soft-deleted slug. The sync report prints each such pair, `gbrain sync
status --source <id> --json` lists it under `identity_downgrades`, doctor
`rename_identity_downgrades` names it, and the purge leaves the old page alone
until the pair gets a disposition; there is no time limit, so a pair can still
be repaired later. Each pair names its remedy, `gbrain repair rename-identity
--source <id> --slug <new-slug>`: preview it, and after the user agrees apply it
to carry the old page's identity (history, links, facts) onto the new page, or
add `--close` to release the hold without carrying it. On a managed source
(`managed_remedy_unavailable`), and when the new page has other readers
(`rename_readers_differ`), only `--close` is available. See
[rename identity](repair.md#rename-identity). Restoring the old page also
settles the pair: run
`gbrain restore <old-slug> --source-id <id> --force` (it then lives beside the
new page; where the old file cannot be re-created the restore names
`--detach`). An unbound classic source on Postgres refuses page writes outside
its checkout, so the report and doctor do not offer the restore there. To move and rewrite a page so it keeps its identity, give it a
stable id or move, commit and sync first, then edit:

```yaml
---
id: roadmap-2026
title: Roadmap
---
```

Two rules decide by `frontmatter.id`. A pair Git reports as a rename (`R<n>`)
whose two files carry the same id, held by no other file in the range and no
other live page, is a rename. A new file and a deleted file that Git did not
pair are a rename only when they share such an id and also show continuity:
the same file name, the same title, or the same bytes. So a note moved to
another folder and rewritten keeps its page, while a new note that reuses a
deleted note's template id starts a fresh page, even when no live page holds
that id.

With `--working-tree`, the decision reads the files on disk and holds only for
the bytes it read. A renamed file edited before its page moves keeps nothing:
classic sync fails that file and the next sync decides again, and a managed
sync refuses `source_changed` and names
`gbrain sync --no-pull --working-tree --source <id>`. A managed sync refuses `page_identity_changed`
(`rename_identity_conflict`) when a file would take over a page whose
`frontmatter.id` differs from the file's own.

`put_page` at a new slug is not a rename. A content-only write cannot prove the
old file is gone, so a create-only `put_page` whose `frontmatter.id` and
content match an existing page resolves to that page (`duplicate`: the receipt
names the existing slug), and the same id with different content indexes both
pages (`shared_id`). There is no `rename_page` operation; a write-side rename
would need the moved file as evidence, which is what the sync route provides.

### A file that lost most of its Timeline

A file counts as it is, also when it comes back without most of its `## Timeline`,
for example because an agent read only the start of a long page and wrote that
back. When a file takes at least ten entries off its page and leaves fewer than
half of them, the sync says so once (`timeline_cut_by_file`): which page, how many
entries went, and the command that brings the page back. `gbrain doctor` names the
page under `timeline_cut_by_file` for 30 days, as long as its Timeline is still
that short. Smaller edits and corrected dates say nothing. This covers managed
sources, Git checkouts and plain folders; not files over 24 MiB.

The command is an ordinary `gbrain revert`. It puts back the whole text from
before the file came in, in the page's file too, so what was written into the
file since then goes into the page's history. It is refused once the page has
changed again; `gbrain doctor` then prints it with the new revision. In a
read-only mirror, whose files GBrain never writes, and for a page over 1 MiB there
is no such command. There the notice says to put the file from before back, from
its repository's history or a backup, and to sync: the page follows its file.

A `gbrain put` that takes entries off a page answers with the same command, under
`timeline_rows_removed.bring_back`.

### Sync is Idempotent — and Resumable

Concurrent runs are safe. Two syncs on the same commit no-op because content
hashes match. If both a cron and `--watch` fire simultaneously, no conflict.

Long syncs also survive being killed: every published page keeps its
receipt and import record, so the next plain sync admits only what is still
unsettled (a company-brain cursor resumes where it stopped), and the sync
bookmark only advances when a pass converges. A progress-aware stall
watchdog (`GBRAIN_SYNC_STALL_ABORT_SECONDS`, default 900, `0` disables) aborts
a run that stops making forward progress and releases the per-source lock so
the next `gbrain sync` picks up from the checkpoint. The checkpoint cadence
and lock-steal grace are tunable via `GBRAIN_SYNC_*` / `GBRAIN_LOCK_*` env
vars — incident-time escape hatches, not everyday knobs.

## Tricky Spots

1. **Always chain sync + embed.** Running `gbrain sync` without
   `gbrain embed --stale` leaves new chunks without embeddings. They exist
   in the database but are invisible to vector search. Always run both
   commands together. The `&&` ensures embed only runs if sync succeeds.

2. **--watch polls, it doesn't stream.** The `--watch` flag polls every 60s
   (configurable). It is not a filesystem watcher or git hook. It exits after
   5 consecutive failures, so it needs a process manager (systemd, pm2) or a
   cron fallback to stay alive. Don't assume it runs forever.

3. **Webhook needs the server running.** If you use a GitHub webhook for
   instant sync, the receiving server must be running and reachable. If the
   server is down when a push happens, that sync is missed. Pair webhooks
   with a cron fallback that catches anything the webhook missed.

<a id="held-files"></a>
4. **One broken file never blocks a sync: it is held.** When a file's content
   refuses deterministically (frontmatter gbrain cannot read without guessing,
   a frontmatter `slug:` naming another page, a file over the size limit,
   content the operator's `content_sanity.junk_disposition=reject` refuses, or
   on managed sync a facts or takes fence that cannot be imported without
   dropping rows), sync holds that file and keeps going: every other file imports, the
   checkpoint advances, and the run reports the hold (`Held <path>: <code> …
   Next: <command>`; JSON `held`, `held_count`, `holds_outstanding`). Files
   gbrain can read exactly after quoting an unquoted value (`author: a (b)
   (original: https://…)`) import and are counted under
   `recovered_frontmatter`, so the generator that writes them can be fixed.
   Holds are durable and visible everywhere an agent looks: `gbrain sources
   status <source>`, doctor `git_held_files`, `get_page` (`file_held`) and
   search (`stale` hits, the `held_files` notice). A held file's page keeps its
   last good revision and is read-only for `put_page` until the file is
   repaired. A hold clears when the file changes, is deleted, or a newer
   gbrain can read it; `gbrain sync --dry-run` lists would-be holds
   (`would_hold`) and counts the files the run would add, modify, soft-delete
   and rename, without writing anything. The backlog fix is one previewed,
   hash-bound command per kind of hold:

   ```bash
   gbrain sources status <source-id>                 # what is held and why
   gbrain repair frontmatter --source <source-id>    # frontmatter holds: preview; writes nothing
   gbrain repair fences --source <source-id>         # fence holds: preview; writes nothing, no model call
   ```

   A fence whose meaning is unambiguous (a missing end marker after the
   table, duplicate row numbers, an invented kind, an assistant holder, ...)
   is not held: managed sync rewrites it losslessly, commits the file and
   reports `fences_normalized` (`gbrain sync --dry-run` lists
   `would_normalize`; `gbrain config set fences.normalize false` turns it off).
   A fence hold (`invalid_fence`) names the fence, section, reason and row
   numbers, never a cell, and clears by itself: the maintenance run's
   `fence_repair` phase repairs it on the owner host (exact rules first, then
   the configured chat model for rows only a rewrite can realign, within
   the daily spend cap) and commits the file.
   `gbrain repair fences --source <source-id>` previews the same repair and
   prints its apply command, which needs no extra consent; frontmatter repair
   does not touch fences. A hold whose reason is `manual` needs a person: read
   the page (`gbrain get --source <source-id> -- <slug>`), edit that fence in
   the file, commit, and run `gbrain sync --source <source-id> --no-pull`. A
   fence refused only while being prepared against the stored page (for
   example a takes row number a stored take already uses) is held in the same
   run as `prepare_time`. See [fence holds](write-refusals.md#invalid_fence)
   and [fence repair](repair.md#fences).

   Walkthrough with real output: [held files](repair.md#held-files); codes:
   [content refusals](write-refusals.md#held-files-and-content-refusals).
   Managed and legacy sync behave the same for frontmatter, size and content
   holds; for fences, legacy sync stores the normalized fence in the database
   (it never rewrites the file), keeps importing a page whose fence cannot be
   normalized with its bad rows skipped (reported in `fence_issues`), and
   never holds it. The fence repair still repairs such a file: on a legacy
   source it re-reads the file, backs it up under `~/.gbrain/backups/`,
   writes and imports it, and leaves the change for you to commit
   (`gbrain sources status` names the `gbrain git commit-push` command until
   you do). Holds never count toward the
   legacy auto-skip streak below. A source blocked by such a file before this
   release recovers on its next sync, or now with
   `gbrain sync --source <source-id> --no-pull`. Teams that want fail-closed
   blocking set `gbrain config set sync.holds fail` (a fence refusal then
   blocks with its typed `invalid_fence` text). Company-brain profile
   sources never hold: their approved manifest keeps blocking, and a fence
   refusal there is fixed in the repository and committed.

   Other failures still fail closed. In legacy sync a file that fails the
   same way `GBRAIN_SYNC_AUTOSKIP_AFTER` consecutive syncs (default 3, set `0`
   to disable) is auto-skipped so the rest of the brain keeps indexing past
   it; `gbrain doctor` keeps warning until you fix or delete it. A repository
   history rewrite still hard-blocks even with `--skip-failed`. For legacy
   sync only, `gbrain sync --skip-failed` acknowledges a known-bad set.
   **Managed sync never acknowledges or auto-skips failed cursors.** Its
   durable failed receipt remains immutable on ordinary replay. Correct the
   cause, inspect local `gbrain doctor`, then rerun the plain
   sync for that source with the same full/working-tree/filter options; it
   retries what the previous invocation recorded:

   ```bash
   gbrain sync --source <source-id> --no-pull
   ```

   This retries with fresh admission; do not add `--skip-failed`
   (`--retry-failed` is a deprecated alias of the plain sync on a managed
   brain). A successful
   full run does not clear a separate failed incremental cursor. Doctor reports
   the remaining run; CLI blocked results exit nonzero and local diagnostics
   include source/path/code/request/run/target. Counts are cumulative for the
   run, not evidence of repeated deletions. Remote doctor exposes only
   source-scoped aggregate diagnostics, not paths or receipt identifiers.

   **Say to your agent:** *"Some files in my notes source are held. Show me
   why and preview the fix."*

5. **Staleness can't read "fresh" forever.** A source whose content stopped
   moving (or whose local clone vanished) would otherwise report fresh
   indefinitely off the stored content timestamp. Content-relative staleness
   ramps toward stale once wall-clock time since the last sync passes a ceiling
   (default 72h; `GBRAIN_STALENESS_CEILING_HOURS` to tune — it tracks
   `GBRAIN_SYNC_FRESHNESS_FAIL_HOURS` unless set). The ramp is gradual, so
   the warn tier still fires before the fail tier. `gbrain status` source
   rows carry `hours_since_last_sync` (raw wall-clock truth) alongside the
   threshold-relative `staleness_hours` that drives the fresh/stale class.

6. **Import checkpoints name the import target, not the caller's CWD.**
   Interrupted `gbrain import <dir>` runs may leave
   `~/.gbrain/import-checkpoint.json` so the next import can resume. The
   checkpoint `dir` is the absolute, resolved import target captured when
   import starts. It is not a cleanup instruction and it must not be
   re-derived from the process working directory. Checkpoints written by
   gbrain include `schema_version: 1`, `owner: "gbrain"`, and
   `kind: "import"` so downstream tools can validate the contract before
   deciding whether to resume. For ordinary imports, completed paths record
   progress, not the revision imported: the next run re-reads current files
   and compares their content hashes with the database, including paths listed
   as completed.
   Unchanged files avoid re-import, but resuming a large import still pays
   the directory-walk, file-read, and hash-comparison cost. Checkpoint timestamps
   and file mtimes are not used as proof that content is unchanged.

   [Company-brain ingestion](company-brain-ingestion.md) uses a separate
   protected database checkpoint tied to an immutable approved committed
   manifest. It can skip paths completed for that admission receipt; it does
   not treat the ordinary import checkpoint as approval to read changed files.

7. **Sync imports commits, not your working tree.** Files written into the
   brain repo but never committed are invisible to incremental sync. Sync
   won't stay silent about them: it prints a NOTE with the drift counts
   (`N uncommitted file(s) not synced`), the sync result object carries an
   `uncommitted` summary (surfaced via `sync_brain` over MCP and in
   `gbrain dream --json` phase details), and the nightly dream cycle reports
   the sync phase as `warn` instead of a clean run. The fix is to commit the
   files, naming them: `gbrain git commit-push -m "<msg>" -- <paths>` (or the
   brain's `scripts/brain-commit-push.sh`), which is safe when other agents
   share the checkout ([shared-checkout git](shared-checkout-git.md)). If your
   workflow legitimately writes without committing, opt in to importing
   uncommitted state with `gbrain sync --working-tree` (one run) or
   `gbrain config set sync.include_working_tree true` (standing config,
   honored by every caller including the dream cycle). Caution before making
   it standing config: untracked means everything `git status` lists as
   untracked — unignored scratch files and secrets included — so review
   `git status` first. Gitignored files stay excluded either way (use
   `--include-gitignored` for those).
   If you later discard uncommitted text a sync has read (`git checkout`,
   `git reset`), the next sync brings that page back to the committed text,
   unless the page was changed in the brain since. The page of a file that was
   never committed stays when the file is gone; sync names it once, and
   `gbrain delete <slug>` removes it. A sync that was killed before it could
   note what it read is the exception: run `gbrain sync --full` once.

8. **A managed brain pulls only through `gbrain sources refresh`.** Managed
   sync never pulls (the CLI implies `--no-pull`) and a cycle asked to
   pull syncs the checkout as it is, because a Git merge rewrites files that
   accepted writes may be publishing into. To take new upstream commits, run
   on the owner host:

   ```bash
   gbrain sources refresh <source-id>
   ```

   It fetches, refuses new writes to every source that shares the checkout
   (`worktree_refreshing`, retryable) until queued ones finish, fast-forwards
   with `git merge --ff-only` and runs the managed `--no-pull` sync for each of
   those sources. `--dry-run` fetches and previews. Uncommitted files the
   upstream does not touch are kept and listed; dirty files it does touch, a
   diverged branch or an unfinished sync cursor refuse with the command to run
   ([refusal reference](write-refusals.md#worktree-refresh-refusals)). Bounds:
   `--wait-drain <seconds>` (default 60; `sources.refresh_drain_wait_ms`,
   `GBRAIN_REFRESH_DRAIN_WAIT_MS`) and `--fetch-timeout-ms` (default 120000;
   `sources.refresh_fetch_timeout_ms`, `GBRAIN_REFRESH_FETCH_TIMEOUT_MS`).
   The member syncs of one run share a budget,
   `sources.refresh_sync_budget_ms` (default 300000; `GBRAIN_REFRESH_SYNC_BUDGET_MS`),
   and each member gets an equal share of what is left, so a scheduled run
   never holds the refresh lock much longer than that and one stalled source
   cannot starve the others. A member that ran out of time, or that another
   sync is importing at that moment, is `deferred`: the run reports
   `sync_deferred`, the refresh still completes (writes to the checkout are
   admitted again) and the next
   `gbrain sources refresh <source-id>` or sync continues from the member's
   last commit. When a refresh was abandoned or rolled back first and a member
   then stays behind, `refresh_status` still says how the refresh itself ended.
   A member whose sync committed nothing in its share (a write no
   consumer claims) is reported in `sync_blocked` as
   [`refresh_sync_timeout`](write-refusals.md#refresh_sync_timeout) and
   catches up on its next sync.
   While it holds the refresh lock, a member's sync derives links only for the
   pages that refresh imported. Once every lock is released, the same run spends
   the rest of the sync's link budget (1,000 pages and 5 minutes, less what the
   imports used) on the source's stale-link backlog. So an uncontended run drains
   as much backlog as a plain `gbrain sync` does, but other refreshes of the
   checkout no longer wait on it. Refreshes drain a source's backlog one at a time
   per brain: a refresh that finds another refresh's drain of the same brain's
   source running skips its own (a plain
   `gbrain sync` derives its own share without that lock). `--json` lists each
   member's drain in `link_backlog`: `outcome` is `drained` (with `pages`
   derived and `remaining`), `skipped` or `failed` (with `message`). A failed
   drain never fails the refresh, and `gbrain extract --stale --source-id <id>`
   runs the backlog on demand (`--dry-run --json` reports its size as
   `stale_pages`).
   `--json` also reports where the run's time went. `phase_ms` holds whole
   milliseconds for each phase the run reached: `fetch`, `precheck` (which
   includes `fetch`), `drain` (waiting for queued writes), `merge` (the fence
   and fast-forward), `sync` (the member imports), `tail` (their post-import
   step) and `backlog` (the drain after the lock). `lock_held_ms` is how long
   the run held the refresh lock, and is absent when the run never took it.
   `GBRAIN_DEBUG=1` prints the same line on stderr.
   A refresh whose process died (a crash, a replaced container) does not
   wedge the checkout: the owner finishes what it can on its own, and the next
   `gbrain sources refresh <source-id>` on the owner host finishes the rest
   the way `gbrain sources refresh <source-id> --resume` does before its own
   refresh. A refresh whose process is still running is never taken over, and
   one whose HEAD cannot be verified waits for the user
   ([`refresh_recovery_required`](write-refusals.md#refresh_recovery_required)).
   `gbrain sources writer status <source-id>` shows who holds a refresh and
   whether it is orphaned. A cron that keeps a managed
   brain current runs the refresh instead of `git pull`, through the same
   [wrapper](cron-schedule.md#calling-gbrain-unattended) as every other
   scheduled gbrain call (so it runs as the owner host). `refresh_diverged`
   means something commits into the checkout outside gbrain: fix that writer
   instead of forcing the checkout
   ([scripts and the managed checkout](shared-checkout-git.md#scripts-and-the-managed-checkout)).
   When the worktree's Git durability is on, a diverged refresh publishes the
   local commits itself (`sources.refresh_publish_diverged` unset; `false` turns it
   off, `true` publishes even with durability off): under its publish lock it scans
   what those commits add (messages, added lines, merge resolutions) and refuses
   `publish_secret_found` naming the file, line and rule when one looks like a
   secret, otherwise it pushes
   the local commits merged with the upstream in memory, the same publish as
   `gbrain git commit-push --push-only --keep-checkout` run as a child process
   with `--scan-secrets` (your own [`pre-push` hook](shared-checkout-git.md#your-own-hooks) can refuse it), and fast-forwards
   to the merge. It never moves the checkout to merge, a conflicting file refuses
   `integrate_conflict` naming it with nothing pushed (with `gbrain.quarantine`
   on, the remote's version is published, this machine's is kept under
   `refs/gbrain/quarantine/`, and the refresh says so), an uncommitted edit to a
   file the upstream changed refuses `refresh_dirty` before anything is pushed,
   an upstream rewritten by a force-push (or one gbrain has no earlier record
   of) still refuses `refresh_diverged`, and `--dry-run` never publishes.
   The Git effects of page writes push the same local commits with the same
   scan: a script's commit holding a secret holds them with `publish_secret_found`
   and nothing is pushed until the user removes it or allowlists a false positive.

   `gbrain sources git-reconcile` does this for every source checkout, and
   autopilot runs it each tick (`autopilot.git_pull false` skips it). A
   checkout gbrain cloned also publishes its local commits;
   `sources.refresh_publish_diverged false` keeps them local. A level
   checkout costs one fetch, so call it as often as you like. To leave one
   source out of publishing and keep its sync, run
   `gbrain config set sources.auto_reconcile.source.<id> false`. Neither
   git-reconcile nor refresh then pushes that checkout's local commits (a
   Git repository several sources share stays unpublished while any of
   them is off, even one whose sync is off), but it still syncs and takes in the
   remote's commits: git-reconcile fast-forwards, or merges them with the local
   ones on this machine. A checkout gbrain manages waits as `refresh_diverged` instead. `gbrain sources status` and
   `gbrain sources git-reconcile --dry-run` show which sources are off.

   **Say to your agent:** *"Bring my notes source up to date with its remote."*

9. **Turn automatic pulls off for every source.** On an unmanaged brain,
   autopilot's freshness sync and its per-source cycle pull a source that has
   a remote URL: a fetch, then a fast-forward under the checkout's writer lock
   with autostash off, so the pull never stashes or rebases files another
   agent is writing ([shared-checkout git](shared-checkout-git.md)). A checkout you keep current yourself (a
   deploy script, a mirror, a branch you rebase by hand) should not be
   pulled behind your back:

   ```bash
   gbrain config set autopilot.git_pull false   # default: true
   ```

   Automatic syncs then index the local checkout as it is (`pull: false` on
   every queued sync job), and the daemon prints `git_pull: off
   (autopilot.git_pull=false)` once per tick (`{"event":"git_pull_disabled"}`
   under `--json`). Per-source `syncEnabled: false` still removes a source from
   automatic sync entirely; an explicit `gbrain sync --source <id>` keeps its
   own `--pull`/`--no-pull` choice. Managed brains never pull automatically
   whatever this key says (item 8).

   **Say to your agent:** *"Stop autopilot from git-pulling my sources; I update the checkouts myself."*

## How to Verify

1. **Edit a file and search for the change.** Edit a brain markdown file,
   then commit and push it with `gbrain git commit-push -m "<msg>" -- <file>`
   (it must exit 0; on an error code follow
   [outcomes](shared-checkout-git.md#outcomes)). Wait for the next sync cycle (cron interval or `--watch`
   poll). Run `gbrain search "<text from the edit>"`. The updated content
   should appear in results. If it returns old content, sync failed.

2. **Compare page count to file count.** Run `gbrain stats` and count the
   syncable markdown files in the brain repo. The page count in the database
   should match. If they diverge, files are being silently skipped (likely an
   unreachable direct connection on IPv4 — see the prerequisite above).

3. **Check embedded chunk count.** In `gbrain stats`, the embedded chunk
   count should be close to the total chunk count. A large gap means
   `gbrain embed --stale` isn't running after sync, leaving chunks invisible
   to vector search.

4. **Gate on the daemon's heartbeat.** If the built-in daemon runs your sync
   (`gbrain autopilot --install`), wire your scheduler's health check to
   `gbrain autopilot --status`. The exit code is the signal: 0 fresh (or
   nothing installed), 1 needs attention (stale heartbeat, never ran,
   paused by a migration, or brain-wide maintenance stalled), 2 the daemon
   took itself out of rotation. `--json` emits the full report, including
   `heartbeat_age_seconds` and `global_maintenance` (the stall verdict the
   daemon writes each full-cycle tick, the same one doctor reports as
   `global_maintenance_stalled`). Status reads only the filesystem — no
   database connection — so it keeps working during the exact outages it
   exists to diagnose.

## Several brains on one host

Each brain gets its own autopilot job. The default brain (`~/.gbrain`, that
is `GBRAIN_HOME` unset or set to your home directory) keeps the shared names:
launchd label `com.gbrain.autopilot`, systemd unit `gbrain-autopilot.service`,
start script `~/.gbrain/start-autopilot.sh`, and an unmarked crontab line.
Any other brain gets names with a suffix: `com.gbrain.autopilot.<suffix>`,
`gbrain-autopilot-<suffix>.service`, `<brain>/.gbrain/start-autopilot-<suffix>.sh`,
and a crontab line ending in `# gbrain-autopilot:<suffix>`. The suffix is the
first 8 hex characters of a random id that `--install` records in
`<brain>/.gbrain/autopilot-install-id`. Every brain logs to its own
`<brain>/.gbrain/autopilot.log`. On macOS, when the brain is on a volume other
than your home folder (an external `GBRAIN_HOME`), launchd can't start a job
whose program or log files are on that volume (it exits 78, `EX_CONFIG`). For
such a brain the job starts the wrapper through `/bin/bash` and logs to
`~/Library/Logs/gbrain/<label>.log` and `.err`. Re-run `--install` to move
an existing job onto this layout.

When the cycle runs in autopilot's own process (a PGLite brain, or `--inline`),
that log gets a line about once a minute: the step, how many files or pages are
done, and how long the run has taken. If a step finishes nothing for five
minutes, the line says so. If it says that the process has not answered, and
the line repeats, the process is frozen and ignores a normal stop. You can end
it with the `kill -9` the line names; the next start continues from the files
already finished. After an hour autopilot ends the frozen process itself, and
launchd or systemd starts it again. It doesn't do that while the files of a
PGLite brain still change or while the brain builds or cleans up a table or an
index. After three freezes in a row at the same step, autopilot stays off and
`gbrain doctor` and `gbrain autopilot --status` say so.
After `gbrain autopilot resume`, launchd, systemd or cron starts it again (without
one of them, run `gbrain autopilot`). A newer gbrain version tries again by itself.
Each single progress event still goes to stderr (`autopilot.err`).

`gbrain autopilot --status [--json]` prints the brain's job name, suffix,
install-id path, wrapper path and log path (`job` in `--json`). `--status`
and `--uninstall` act only on that brain's job.

- **Moving a brain** keeps its id and job. `--status` reports
  `needs_reinstall: wrapper_missing` until you run
  `GBRAIN_HOME=<new parent> gbrain autopilot --install`, which repoints the
  same job.
- **Copying a brain** (`cp -r`) gives the copy a new id on its first
  `--install`, so the original brain keeps its job.
- **Upgrading from an older gbrain**: a non-default brain installed before
  per-brain names ran under the shared names. `--status` reports
  `needs_reinstall: legacy_shared_job`; `GBRAIN_HOME=<parent> gbrain autopilot --install`
  replaces that shared job with the brain's own job and says so.
- **`autopilot_job_owned_by_other_brain`**: installing the default brain
  refuses when the shared job still runs another brain. Run the printed
  `GBRAIN_HOME=<parent> gbrain autopilot --install` for that brain first, then
  install the default brain again.

---

*Part of the [GBrain Skillpack](../GBRAIN_SKILLPACK.md).*
