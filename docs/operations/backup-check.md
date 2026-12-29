# The monthly backup-coverage check

gbrain checks local backup configuration on an interval and uses bounded remote
readback to verify committed repository HEADs. It warns through the harness you
use when recovery evidence is missing. This is a point-in-time Git check, not
proof that a whole brain could be restored.

## What is covered

| Asset | How it's checked | Warn condition |
|---|---|---|
| Source repos (every non-archived source with a `local_path`) | Local Git discovery, deduped by root and capped at 500 roots/run; trusted local read-only `git ls-remote` verifies clean HEAD against the remote | No configured origin, dirty/unpushed work, missing/mismatched remote HEAD, stale/unknown evidence, or failed push without newer matching readback cannot count as verified recovery. |
| Bootstrap workspace (skills/, memory/, brain/, identity) | file plane: the install receipt's `repo_url` + the per-root push-status files | receipt without `repo_url` → warn; a failing background push → flagged row only (the push-failure banner owns that alarm) |
| Google / GitHub connector sources | persistence mode and worktree binding | none on its own: a managed unbound source (`connector_database`) and an unmanaged source whose directory is missing or not a Git repo are `connector` info rows. A bound connector, or one whose directory is a Git repo, is checked as a source repo. |
| DB-only brain (pages exist, nothing git-backed) | page count + absence of any git-backed asset | warn on PGLite (local disk loss risks these pages); info on Postgres (database placement and external backup are unverified) |
| `db_only` storage-tier pages | `gbrain.yml` per source | info row: dump with `gbrain export --source <id> --dir BACKUP_DIR/<id>` (replace `BACKUP_DIR` with a durable backup directory) to somewhere OUTSIDE the gitignored dirs (`--restore-only` is the wrong direction for a backup) |
| Harness-native skill dirs (e.g. the agent's installed skills) | skillpack bridge state | info only — these are installed COPIES; the originals live in repos |

`configured_repos` records configuration; the legacy `recoverable_repos` field
counts only clean HEADs with fresh matching remote readback. A newer matching
readback can supersede a recorded push failure without erasing that history.
An offline, unavailable, mismatched or not-yet-probed remote is **unknown**, not
green. Git evidence covers committed files only: DB-only pages, facts,
configuration and credentials need a separate backup and restore drill. Managed
Postgres placement alone is not proof of a remote database backup. For a source
that is not a Git repository, doctor's fix is the engine's [full
backup](../guides/memory-boundaries.md#full-backup): `gbrain backup create` on
PGLite, a `pg_dump` of the brain's database on Postgres, never a Markdown export.
`gbrain backup create` records its archive in `~/.gbrain/full-backup.json`, and for one
check interval such a source, or a brain with no source folder, is an info row that
names the archive instead of a warning. The check doesn't look whether the archive is
still there, and a `pg_dump` isn't recorded.

**Not covered by Git evidence:** the DB file itself (`~/.gbrain` is
deliberately gitignored — only Git-backed content rebuilds via `gbrain sync`);
mounted brains (the verdict cache is host-brain-scoped —
computes against a mounted brain are never persisted); pure-HTTP thin-client
installs (no local CLI on the brain host — nothing there can probe git);
proof that a remote can accept a future push; DB pages that belong to no source on an
install that HAS a workspace repo (whether the workspace write-through covers
them is not verified — the `undeclared_db_only_pages` doctor check is the
page-level audit). The OpenClaw context line is bounded per process (once per
24h); an install that restarts its serve constantly and never fires any
recording channel can see it more often than the recorded-notice cap.

## Where the warning reaches you

One compute, one cached verdict (`~/.gbrain/backup-status.json`), five render
channels — all bounded by the shared nag budget:

1. **Claude Code banner** (`gbrain hook user-prompt` → `systemMessage`, shown
   directly to you; a pending push-failure banner outranks it).
2. **Claude Code session-start digest** (model-visible note).
3. **MCP tool responses** (one aggregate extra content block per stdio serve
   process — counts only, never paths; reaches Codex, OpenClaw, and
   plugin-only installs, which all register stdio serves). HTTP serves attach
   no notice: a remote thin client's token scope doesn't grant the host's
   backup posture, and a remote-triggered display must not spend the local
   notice budget.
4. **CLI stderr** on most `gbrain <cmd>` invocations (serve/hook/jobs/call,
   the upgrade surfaces (`upgrade`/`post-upgrade`/`check-update`/`self-upgrade`),
   and the check's own surfaces are excluded; `--quiet` and
   `GBRAIN_SKIP_STARTUP_HOOKS` silence it). The machine marker
   `BACKUP_LOCAL_ONLY <n>` prints on non-TTY stderr for agents, plus a one-line
   human sentence.
5. **OpenClaw context engine** (one ⚠ line, read-only against the budget).

Two more surfaces spend the same budget without being passive nags: `gbrain
backup status` records an impression when it prints a warn verdict (you just
saw the full table — the passive channels go quiet for 24h), and the advisor
collector records one when it emits backup findings.

Nag budget: at most one impression per 24h across channels, at most 3 per
channel per month **per verdict** (a changed verdict — a repo fixed or a new
one gone local-only — re-arms the per-channel count mid-month), at most 3
recorded impressions per month TOTAL. Fixing the repo (or a new month) re-arms
it; ignoring it goes quiet until next month.

## Commands

```
gbrain backup status [--json]   # verdict + per-asset table + recovery scope; may reuse a recent warning
gbrain backup check  [--json]   # force the next bounded readback sweep
```

For the **local host PGLite installation**, use a separate full archive when
you need DB-only pages, facts and installer-managed state, not merely Git
coverage. Quiesce file writers, choose a private durable destination outside
the source tree and get the owner's consent before copying this sensitive
archive off-machine. Restore only into a **new, absent** root on a scratch
installation; reconnect excluded credentials/services and verify saved memory
before treating it as recovery evidence:

```bash
gbrain backup create --output /absolute/private/archive.gbrain-backup
gbrain backup restore /absolute/private/archive.gbrain-backup --into /absolute/new-root
```

The restore quarantines unfinished jobs and does not start automation. It
does not overwrite an existing root. This local archive path is not a hosted
Postgres backup procedure; arrange and test a separate Postgres backup there.

Exit codes: 0 ok / 1 warn / 2 usage error. Two forced-0 paths: the global
`--quiet` flag (the detached-spawn mode) always exits 0, and a disabled check
(`backup.check_enabled=false` / `GBRAIN_BACKUP_CHECK=0`) exits 0 even on a
cached warn — automation reading exit codes sees the off switch as all-clear,
never a stale failure. `status` answers from the cache when it's ok,
recomputes when stale, but may reuse a recent warning. Missing or locked-engine
evidence never becomes an enabled CLI all-clear. A read that fails is never an all-clear either: an unreadable install receipt shows as an unknown `bootstrap_workspace` row (`receipt_unreadable`, keeps the verdict in warn), an unreadable `gbrain.yml` (any read error except a missing file, including a source inside the bootstrap workspace) as an unknown `db_only` row (`storage_config_unreadable`, also keeps the verdict in warn), a receipt behind a directory that cannot be searched counts as unreadable rather than missing, and an unreadable page+fact count marks the verdict degraded ("the database was unreadable during the check"). A missing receipt or `gbrain.yml` is simply empty. A refresh that fails falls back to the cached verdict marked degraded, without its cached page+fact count. Failed refreshes leave the
durable cache untouched and return a degraded non-green view. The `--json`
payload includes `configured_repos`, per-asset `configured_remote` and
`verification`, `remote_check_at`, and a bounded `recovery_scope`.

Trusted local, non-quiet backup CLI and doctor may perform read-only remote
probes: at most eight refs per sweep, within a shared eight-second probe budget
and two-second subprocess timeouts, without prompts, pushes or fetches. For a
slow remote, `gbrain config set backup.remote_timeout_ms <ms>` (database
setting; `GBRAIN_BACKUP_REMOTE_TIMEOUT_MS` wins) sets each remote probe's slot,
clamped to 500-30000 ms; the sweep budget grows to four slots when that is more
than eight seconds. A probe that runs out of its slot is counted in
`totals.remote_timeouts` and shown as "remote check timed out": the backup is
unconfirmed, not missing (#6907). The local dirtiness read stops at the first
changed path, so a tree with a very large `git status` listing reads `dirty`
instead of `unknown / probe_failed`. Pending
and oldest evidence is rotated first rather than probing the same roots each
time. Evidence expires after one hour even if the configured coverage interval
is longer. Reuse retains its original timestamp and requires unchanged source
identity, physical Git directory, HEAD, branch, origin, push-status identity and
a clean tree. Roots beyond the budget report `budget_exhausted`; successive
sweeps can cover them. A probe starts only when its full two-second slot is
still inside the eight-second budget: a root that would get less is deferred
(`budget_exhausted`, and earlier `verified` evidence for it is kept) rather
than probed on the leftover and recorded as `unavailable`. Background and stdio refreshes use local probes only;
remote MCP doctor reads aggregate cache only, with no engine or Git access.

### Remote verification and your Git configuration

The probe runs `git` with an allowlist of your environment, so it reads your own
`~/.gitconfig`, credential helpers and `url.<base>.insteadOf` rewrites:
`HOME`, `PATH`, `XDG_CONFIG_HOME`, `SSH_AUTH_SOCK`, `GIT_CONFIG_GLOBAL`,
`HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` (upper and lower case), plus
`USERPROFILE`, `APPDATA` and `SystemRoot` on Windows. It never passes `GIT_DIR`,
`GIT_WORK_TREE` or any other variable, and it always disables prompts.

A deploy key works through `~/.ssh/config` (`Host` with `IdentityFile`). The
probe sets its own `GIT_SSH_COMMAND` (`ssh -oBatchMode=yes
-oStrictHostKeyChecking=yes -oConnectTimeout=2`), so a `GIT_SSH_COMMAND` you
export is not used, and the remote's host key must already be in `known_hosts`.

| `verification.state` | Meaning | What to do |
|---|---|---|
| `verified` | The remote branch HEAD matches a clean local HEAD. | Nothing. |
| `missing_ref` | The remote answered but has no such branch. | `git push -u origin <branch>` <!-- gbrain-allow-shared-tree-git: one-time first push that creates the remote branch and sets its upstream -->, then `gbrain backup check`. |
| `mismatch` | The remote HEAD differs from the local HEAD, or the tree changed during the probe. | Push or pull until they match, then `gbrain backup check`. |
| <a id="remote-unavailable"></a>`unavailable` | `git ls-remote` failed: no network, authentication refused, or an unknown host key. `cause` says which kind: `timeout` (the remote did not answer within its full slot, `backup.remote_timeout_ms`, default two seconds; reported as "remote check timed out" and counted in `totals.remote_timeouts`, never as a missing backup) or `exit` (git exited with an error). The probe passes only `HOME`, `PATH`, `XDG_CONFIG_HOME`, `SSH_AUTH_SOCK`, `GIT_CONFIG_GLOBAL`, `HTTPS_PROXY`/`https_proxy`, `HTTP_PROXY`/`http_proxy`, `NO_PROXY`/`no_proxy` (and `USERPROFILE`, `APPDATA`, `SystemRoot` on Windows). | Run `git -C <root> ls-remote origin` in the same shell; credentials must come from your Git config, a credential helper, `~/.ssh/config` or the SSH agent, not from a prompt or `GIT_SSH_COMMAND`. |
| `budget_exhausted` | The sweep's eight-probe or eight-second budget ran out first, or this remote would not have received its full two-second slot. | Run `gbrain backup check` again. |
| `stale`, `not_checked` | Earlier evidence expired or no probe ran yet. | `gbrain backup check`. |

When does the compute actually run? On any of: `gbrain backup check`, a stale
cache at `backup status`/doctor/advisor time, `gbrain sync` completion, the
serve process (stdio only) when the cache is stale or a warn verdict is >24h
old, and a detached spawn from the session-end hook. Automatic triggers
self-throttle to once per `backup.check_interval_days`. The monthly recompute
can add a few seconds to one local advisor/doctor run (the 500-root probe cap
bounds it).

## Config + kill switches

```
gbrain config set backup.check_enabled false        # off (file plane)
gbrain config set backup.check_interval_days 30     # default 30; set rejects values < 1
GBRAIN_BACKUP_CHECK=0                               # env kill switch (everything)
GBRAIN_BACKUP_CHECK_DAYS=<n>                        # env interval override (wins over config)
gbrain config set backup.remote_timeout_ms 6000     # remote probe slot, 500-30000 ms, default 2000 (database)
GBRAIN_BACKUP_REMOTE_TIMEOUT_MS=<ms>                # env slot override (wins over config)
```

Interval values below 1 or non-numeric (env or a hand-edited config file) fall
back to the 30-day default — `DAYS=0` never means "recompute every dispatch".
Disabling silences compute AND every render channel, including a stale warn
cache, and forces `backup status` to exit 0. `GBRAIN_HOOKS=0` already silences the hook channels;
`GBRAIN_SKIP_STARTUP_HOOKS` silences the CLI rail.

## State files (machine-owned, under `~/.gbrain/`)

- `backup-status.json` — the cached verdict. Written only by a successful
  probed compute; deleted automatically when a fix lands (`bootstrap repo`,
  `sources harden`, `sources push` success). A compute that couldn't read the
  brain database returns a `degraded: true` verdict (shown as "verdict is
  partial (not cached)" in `backup status`, and as a `degraded` field in
  `--json`) — it is never persisted and never replaces a probed cache. Old,
  future-dated or inconsistent remote evidence cannot produce verified counts.
- `backup-nag-state.json` — the bounded-nag ledger (per-channel counts, the
  24h dampener, the monthly global cap, the spawn debounce).

Both are fail-open: corrupt or missing files never break a session.

## Privacy

Remote/MCP surfaces render **aggregate counts only** — never a local path or
source id. Full per-asset detail (which repo, which fix) is local-only:
`gbrain backup status` on the brain host.

## Fix recipes

- Workspace with no repo: `gbrain bootstrap repo` (creates a private repo,
  verifies privacy, pushes).
- A source repo with no remote:
  `git remote add origin git@github.com:you/your-brain-repo.git && git push -u origin main`, <!-- gbrain-allow-shared-tree-git: one-time first push that creates the remote branch and sets its upstream -->
  then `gbrain sources harden <source-id>` for auto-push durability.
- Unpushed workspace work: for a managed canonical worktree, inspect the managed writer with `gbrain sources writer status --probe --json` (legacy bulk push is refused there); otherwise `gbrain sources push --path <workspace>`.
  On a managed worktree the persistence coordinator commits and pushes as Git effects; the probe lists `effects`, `blocking_effects` and `recent_failures`, and a parked push is retried with `gbrain sources writer retry-effects <source> --request-id <id>`. gbrain's own ownership stamp (`.gbrain-owner.json`) never counts as uncommitted work, the session hooks never start `sources push` there, and a root with no `origin` remote reads `no_remote` (add one: `git remote add origin <url>`) even after a recorded push refusal. A recorded push failure stops warning once the tree matches its origin branch with nothing uncommitted.
- db_only pages: `gbrain export --source <id> --dir BACKUP_DIR/<id>` for
  each source the row names, with `BACKUP_DIR` replaced by a directory
  outside the gitignored dirs (another disk, another repo, anywhere durable). One directory per source:
  an unscoped export refuses when two sources share a slug.
- A dirty source repo (uncommitted changes): `gbrain sources push <source-id>`
  (secret-scanned commit and push), or discard the changes, then run
  `gbrain backup check`. Remote evidence is only read for a clean tree.
- Google or GitHub connector sources without a Git-backed directory (managed
  and unbound, or unmanaged with a missing or non-Git directory): they appear
  as `connector` info rows and do not keep the check in warn. Their pages come
  from the provider API, so recovery is `gbrain sync --source <id> --full`,
  within the source's configured history window. A bound connector, or one
  whose directory is a Git repo, follows the source-repo recipes above.

## Recovery drill (prove the answer is real)

An unverified recovery path is as fake as an unverified backup. Once a
quarter, on a scratch machine or empty directory:

1. `git clone git@github.com:you/your-brain-repo.git && cd your-brain-repo`
2. `gbrain bootstrap attach` — the body travels; identity, memory, and skills
   come back from the repo.
3. Re-add any extra sources: `gbrain sources add <id> --path ../your-wiki`
   (or `--url` for managed clones).
4. `gbrain sync && gbrain embed` — the pages that have a file come back from
   the repos. What [lives only in the database](../guides/where-your-memory-lives.md#only-in-the-database)
   comes back from a database backup.
5. `gbrain doctor` — inspect findings; a green Git check alone does not prove
   database facts, configuration or credentials were restored. Test those from
   a separate backup on an isolated destination.

Windows directory-descriptor fsync portability is covered by Linux fault
injection and restore drills, and the archive layer's write → read →
cluster-extract round trip runs natively on the `windows-latest` CI row
(`test/backup-archive-roundtrip-5312.test.ts`). A separate Windows PGLite
`dumpDataDir` failure remains unresolved; do not infer full Windows restore
support from the Git check. If you copy a brain by hand instead, copy the
tree, not just the files: the PGLite data directory needs its empty
directories (`pg_tblspc`, `pg_wal/archive_status`, `pg_notify`, …), and a
file-only copy fails to open with a message that reads like corruption.

If a drill fails, fix the gap while the original disk still works. This check
does not itself certify the database or full agent recovery.
