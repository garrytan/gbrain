# Releasing & contributing (gbrain)

The full release + contributor process. [AGENTS.md](../AGENTS.md#land-a-change) says how an
ordinary change lands. **For a release, read this in full and use `/ship` — never hand-roll a release.**

## Pre-ship requirements

Before a release (/ship) or reviewing (/review), always run the full test suite.
Two equivalent paths:

**Path A — local CI gate (recommended, v0.23.1+):**
- `bun run ci:local` runs the entire stack inside Docker: gitleaks (host),
  guards + typecheck, then 4-shard parallel unit + E2E against four pgvector
  containers plus a transaction-mode PgBouncer service (unit phase keeps
  `DATABASE_URL` unset; `--no-shard` for the legacy sequential flow). Stronger
  than PR CI's four-file Tier 1 job; closer to what nightly Tier 1 catches. Spins
  up + tears down postgres automatically via `docker-compose.ci.yml`. Override
  the host port with `GBRAIN_CI_PG_PORT=5435 bun run ci:local` if 5434 collides.
- `bun run ci:local:diff` checks a doc-only diff in seconds (gitleaks plus
  `scripts/ci-doc-checks.sh`) and runs the full gate for any other diff: E2E
  narrowing is retired (see docs/TESTING.md "E2E selection").
- `bun run ci:ubicloud` (and `ci:ubicloud:diff`) runs the same lanes across ten
  ephemeral Ubicloud VMs in about five minutes instead of one Docker host. Needs
  `UBICLOUD_API_KEY` or `UBICLOUD_API_TOKEN`; see "Ubicloud fan-out" in
  [docs/TESTING.md](TESTING.md).

**Path B — manual lifecycle (still supported):**
- `bun test` — unit tests (no database required)
- Follow the "E2E test DB lifecycle" steps in
  [docs/TESTING.md](TESTING.md) to spin up the test DB, run
  `bun run test:e2e`, then tear it down.

Both must pass. Do not ship with failing E2E tests. Do not skip E2E tests.

**Always run typecheck before pushing.** Neither `bun test` (the bun runner)
nor `bun run test` gates on types — `bun run test` is just
`bash scripts/run-unit-parallel.sh` (the sharded unit runner; no typecheck,
no shell pre-checks — see the test-tier table in [docs/TESTING.md](TESTING.md)).
Three ways to actually gate on types:

1. `bun run verify` — runs the shell guard checks (privacy, jsonb, source-id,
   progress-to-stdout, …) plus `bun run typecheck` in parallel
   (`scripts/run-verify-parallel.sh`). Use this mid-branch.
2. `bun run typecheck` — standalone TypeScript checking with native incremental
   analysis in ignored `node_modules/.cache/gbrain-typecheck.tsbuildinfo`. Cold
   checks still analyze the whole project; repeated checks reuse compiler state
   while retaining input invalidation and diagnostics. See [Testing](TESTING.md).
3. `bun run ci:local` — the full local CI gate from Path A.

The trap is: writing a new test, running `bun test test/foo.test.ts`,
seeing it pass, pushing — and CI's separate typecheck stage rejects an
invalid type literal that the runner accepted. Caught one of these
shipping the v0.23.2 round-trip E2E (`type: 'reflection'` is not a
member of `PageType`). Run `bun run typecheck` once before push, even
when only test files changed.


## Generated artifacts

`bun run regen:all` regenerates every generated artifact offline and keyless
(schema bundles, error-code and agent-protocol blocks, harness reference, tool
catalog, skills manifest, metric glossary, CLI flag registry, plugin tree and
persona variants, structural-suites manifest, then `llms.txt`/`llms-full.txt`
last) and lists the files it changed. Run it before pushing whenever a
freshness gate could fail; a second run changes nothing. `bun run verify`
runs the read-only half, `check:regen-all`, which names each stale artifact and
the same fix; stale docs are [shown, not blocking](ci-guards.md#shown-checks). Contract goldens (export surface, CLI goldens, SQL
text) are behavior pins, so `regen:all` leaves them alone unless you pass
`--goldens`, and each changed golden needs a reason in the PR body. Goldens
that need Postgres are named in its output with their own command.

### Merge master

`bun run merge:master --head <pull request commit>` brings `origin/master` into a
pull request when only files that nobody writes by hand conflict. It works in a
temporary checkout, prints the merge commit (first parent the pull request,
second parent `master`) and pushes nothing. It settles three kinds of conflict:

- **Generated files:** it takes `master`'s and runs `regen:all`.
- **Count and file lists** (`scripts/*-baseline.tsv`, `scripts/module-size-limits.tsv`,
  `test/postgres-unit-arms.txt`): row by row. Each row comes unchanged from one side,
  so a merge never raises a count that nobody raised in a pull request.
- **Stored results** (the export surface, `cli/tools-json.json` and the skills lock
  history): value by value, by the same rule. The size and hash in
  `cli/tools-json.json` come from running the merged program.

The first and third kind are listed in [`scripts/rebuilt-files.txt`](../scripts/rebuilt-files.txt). A file
belongs there only if nothing in it is written by hand and a required check compares it
with what it comes from. The merge lane's landing check reads that list from `master`,
never from the pull request.

It stops, changes nothing and names the files when both sides changed the same row
or value, when anything else conflicts, or when the two changes together fail a
list's own check. A person settles those.

## Nightly-red issues

`.github/workflows/nightly-watch.yml` runs `scripts/nightly-issue.ts` after every
scheduled workflow and keeps one issue per workflow titled `Nightly red: <workflow>`
(label `nightly-red`). The issue body lists the failing job and step pairs, the
first red run and the commits since the last green one, the `gh workflow run`
re-check, and a "Next step for the agent" block plus a JSON block.

- **Owner:** the agent on release duty owns every open `nightly-red` issue; Garry is
  the escalation for owner-only actions (secrets, repository settings).
- **Response within 24 hours:** a repair PR, or a row in
  `.github/nightly-known-red.tsv` (job, failure signature, the owning TODOS.md entry,
  a review-by date). The file holds at most 3 rows; fix one before adding another.
  A matching cell keeps the issue open with the `known-red` label; a new failure in
  the same job opens a new incident; a passed review-by date asks for a fix again.
- **Closing:** nightly-watch closes the issue only when a later scheduled run is
  green with complete evidence and every previously failing job executed. A
  skipped job never closes it. A run id inside a job's name doesn't count, and a
  job that was renamed counts as executed when the whole run passed and has a new
  job for each one gone since the red run.
- **Re-check after a fix:** `gh workflow run <workflow>.yml --ref master`, then
  `gh workflow run nightly-watch.yml -f run_id=<that scheduled run id>` to preview
  (`-f dry_run=true`) or apply the issue update.
- **Dependency advisories:** pull requests block on `bun audit` only when they change
  `bun.lock`, `admin/bun.lock`, `patches/` or a package.json dependency field, or
  carry the `dependency-audit` label. A `release/*` pull request always blocks, on
  `bun audit` and on the OSV scan. Pushes and the nightly run always block, so a
  new upstream advisory shows up as one red nightly instead of every open PR.

## Master-red issues

nightly-watch keeps one `master-red` issue per workflow (`Master red: Test`,
`Master red: E2E Tests`) for push-to-master runs; scheduled runs stay in
`nightly-red`. The body names each failing job, every failing test file with
its `bun run test:stress` reproduce line, and the suspect range (last green
push SHA, first red SHA, merged PRs). Labels, close rules and recovery steps:
[CI red runbook](ci-red-runbook.md#ci-issue-labels).

- **Owner:** the agent on release duty owns every open `master-red` issue, as
  for `nightly-red`; Garry is the escalation for owner-only actions.
- **First response within 1 hour:** a comment or a linked repair PR. CI health
  measures it; nothing enforces it.
- **Response:** a repair PR whose body says `Fixes #<issue>`. Known-red rows
  never apply to push runs. A master-red repair PR is fast-tracked when Garry
  asks.
- **Closing:** nightly-watch closes the issue on a green push run where every
  previously failing job (E2E Tests: every failing test file) ran and passed
  with complete evidence. Without a merged repair PR it opens `flake` issues.

## Merge queue

`test.yml` and `e2e.yml` carry `merge_group` triggers. They are inert until the
merge queue is enabled for `master` in the repository settings; check with
`gh api repos/garrytan/gbrain/rulesets` (or the branch protection page). Queue runs use
the pull-request profile against the queued merge commit: primary native scope,
the 2,500-write soak and the 10,001-page export scale; the E2E selector diffs the
queued commit against `master`.

- Without the queue, a release rebases onto the latest `origin/master` and re-runs
  the full CI (`test.yml`, `e2e.yml`, persistence-validation) immediately before
  merging, because a stale base can break master even when the PR was green.
- With the queue on, `gh pr merge` only enqueues the PR. Wait until the PR is
  actually merged (`gh pr view <n> --json state,mergedAt`) before tagging,
  announcing or starting dependent work.

## Releases per batch

PRs no longer pick a version. A PR adds a changelog fragment and lands;
a release PR, opened a few times a day, gives every fragment that reached
master since the last release one version and writes all the stamps at once.
`.gstack/ship-policy.json` turns this on (`changelog_fragments`,
`merge: "direct"`), and gstack's /ship, receipt and land commands follow it.

**How a PR lands.** Every PR, release PRs included, lands on master as one
squashed commit whose subject is the PR title followed by `(#<number>)`, so
`git log --oneline master` reads as a list of changes, with no
"Merge pull request" lines and none of a branch's own housekeeping commits.
The maintainer's merge step makes that commit; its body is the PR's
summary lines, and everyone else who wrote commits on the branch is
credited with a `Co-authored-by:` trailer. Only the landing squashes. A
branch brings master in with a merge commit and is never rebased or
force-pushed; `history: "no-rewrite"` in `.gstack/ship-policy.json` makes
/ship refuse any history rewrite while landing each PR as one squashed commit.
Write the PR title as the one line a
reader of the log should see.

**What a PR carries.**

- `changelog.d/<branch-slug>.md`: the PR's CHANGELOG entry with no version
  heading (bold one-line summary, then the itemized sections; voice rules
  below). /ship writes it. Front matter may say
  `important: security|regression|data-loss`, where regression means one in
  a release that is on stable ("Daily stable check"); releases are PATCH
  only, so `scripts/build-behavior-changes.ts` (in `check:regen-all`) refuses
  a `bump:` line other than `patch` and any other `important:` class. Format:
  [changelog.d/README.md](../changelog.d/README.md).
- One `behavior-changes.d/<id>.md` file per new upgrade-notice row, named
  in the fragment as `<!-- behavior-change: <id> -->`
  ([behavior-changes.d/README.md](../behavior-changes.d/README.md)).
- A `deprecations.d/<id>.md` record before removing or renaming anything
  stable promises to keep
  ([deprecations.d/README.md](../deprecations.d/README.md)).
- Its own schema migrations, numbered master's latest + 1 when written.
- Nothing else that carries a version: no edit to VERSION, the package.json
  version, the plugin manifests, the BOOTSTRAP stamp, the plugin or template
  trees, a released CHANGELOG section or a released `since:` row. The PR
  title is plain words with no version in front.

**The release PR.** The merge lane runs `gstack-release-stamp open`. On a
fresh worktree of `origin/master` it sets VERSION to master's PATCH + 1,
runs `bun scripts/release-restamp.ts --stamp-only <version>` (every required row
of the ["Version locations"](#version-locations) table plus the plugin, variant and
template stamp lines; no fetch, no merge, no commit) and
`bun scripts/build-behavior-changes.ts`, which dates each pending
`behavior-changes.d` marker with the new version, in the order the fold
writes them, then folds every `changelog.d` fragment under one
`## [<version>] - <date>` heading and deletes the fragments. It
pushes `release/<version>` and opens the PR. The lane lands it with
`gstack-ship-queue land --pr <n> --pin <head>`, which accepts only a head
that is exactly the release stamp of master's tip. The release PR runs the
cheap tier; release.yml's ci-gate waits for the full Test and E2E push runs
on the release commit before anything publishes.

**When releases happen.** At 00:00, 06:00, 12:00 and 18:00 UTC the merge
lane opens a release when master holds at least one fragment and the last
release is 4 hours old or more. It also opens one right after landing a PR
whose fragment says `important:`, so an important fix is in a published
release within about an hour and can go to the stable channel (see "Daily
stable check").

**What refuses a bad release.** gstack's land refuses a release head that
changes anything but stamps, the CHANGELOG fold and `release_outputs` (here
`src/core/behavior-changes.generated.ts`, which it regenerates and compares
byte for byte). release.yml runs `bun scripts/check-behavior-since.ts --stamped`,
which refuses a release commit that still holds a `changelog.d` fragment,
a literal `since: 'TBD'` row or a stale behavior-change table, and fails
closed when `.gstack/ship-policy.json` is missing or unparsable. A cancelled
or skipped Test or E2E push run fails the gate with the `gh run rerun <id>`
to run; the gate no longer follows to a later commit with the same VERSION,
because between releases every master commit shares one, and a
`workflow_dispatch` refuses unless master HEAD is the release commit.

**Migration collisions.** Two open PRs can take the same migration number.
GitHub then reports the second one conflicting (both edit the generated
registry), and `check:schema-migration-order` fails on the merged tree.
`bun run migrations:renumber` renumbers the branch's own migrations after
master's latest (file name, export name and `version:` literal; the rest
must be token-identical) and regenerates the registry, as step 5 of
[Release restamp](#release-restamp) describes. That makes a new head, which
needs a new full CI run. Migration numbers stay sequential for the reason
given there.

**Converting an open stamped PR.** A PR written before this switch still
carries a version. `bun run release:unstamp` merges `origin/master`, puts
every stamp back to master's version, moves the branch's CHANGELOG entry to
`changelog.d/<branch-slug>.md` and its appended plain-text
`BEHAVIOR_CHANGES` rows to `behavior-changes.d/` (with their markers),
puts the notice file and its size-table row back to master's, and commits
once. The moved rows have no `kind:` yet: add one to each before pushing
(`bun run check:public-surface` refuses a new row without it). It refuses, with the fix, a branch with no entry of its own, one that
edits a released CHANGELOG section, one that carries other PRs' entries (land
or convert those first), and notice rows it can't move (rows without an id,
rows whose text is a function, edits other than appending). Plain
`release:restamp` refuses once master's policy says `merge: "direct"`.

**Why notice rows are files.** Every PR used to append its row to the end of
one array in `src/core/behavior-change-notice.ts`, which also raised that
file's line in `scripts/module-size-limits.tsv`; those two lines were the
second-largest source of master conflicts after the stamps. Rows in their
own files, which the release never edits or deletes, touch neither line.

## Version locations

`VERSION` is the single source of truth. Only the release PR writes these; its
title and version-bump commits read `vMAJOR.MINOR.PATCH.MICRO <type>(<scope>): <summary> (#ref)`.

**Version format is mandatory: `MAJOR.MINOR.PATCH.MICRO`** (four numeric segments, no leading `v`). Historical 3-segment versions in `git log` and migration filenames (`skills/migrations/v0.21.0.md`, `src/commands/migrations/v0_21_0.ts`, migration tests) stay historical. Conflict recovery: [version-recovery.md](contributing/version-recovery.md).

**Required (every release must update every row):**

| File | Format / notes |
|---|---|
| `VERSION` | Single source of truth: bare `MAJOR.MINOR.PATCH.MICRO` (no leading `v`). |
| `package.json` | `"version": "X.Y.Z.W"` — cross-checked against `VERSION` by CI. |
| `CHANGELOG.md` | `## [X.Y.Z.W] - YYYY-MM-DD` header + upgrade block. |
| `TODOS.md` | Inline `vX.Y.Z.W` refs only when filing new follow-up entries. |
| `openclaw.plugin.json` | `"version": "X.Y.Z.W"` (`test/openclaw-plugin-manifest.test.ts`). |
| `.codex-plugin/plugin.json` + `.claude-plugin/plugin.json` | `"version": "X.Y.Z.W"` (`test/codex-plugin-manifest.test.ts`). |
| `BOOTSTRAP_FOR_AGENTS.md` | `<!-- gbrain-runbook-stamp: X.Y.Z.W -->` (`scripts/check-bootstrap-tag.sh`). |
| `templates/bootstrap/template-repo/` | Regenerate via `bun run scripts/generate-template-repo.ts --out templates/bootstrap/template-repo` (`scripts/check-bootstrap-templates.sh`). |

**Auto-derived (refresh with their generators):** `plugin/` + `plugin-variants/` (`scripts/check-plugin-tree.sh`), `plugins/gbrain-context-engine/` (`bun run build:openclaw-plugin`), `bun.lock` (`bun install`), and `llms.txt` / `llms-full.txt` (`bun run build:llms`).

## CHANGELOG + VERSION are branch-scoped

Under [releases per batch](#releases-per-batch) a PR writes only its
`changelog.d` fragment; the voice rules below apply to that text, and the
version and placement rules apply to the release PR.

**VERSION and CHANGELOG describe what THIS branch adds vs master, not how we got
here.** Every feature branch that ships gets its own version bump and CHANGELOG
entry. The entry is product release notes for users; it is not a log of internal
decisions, review rounds, or codex findings.

**Write the CHANGELOG entry at /ship time, not during development.** Mid-branch
iterations, review rounds (CEO/Eng/Codex/DX), and implementation detours belong
in the plan file at `~/.claude/plans/`, not in the CHANGELOG. One unified entry
per branch, covering what the branch added vs the base branch.

**Never edit a CHANGELOG entry that already landed on master.** If master has
v0.18.2.0 and your branch adds features, bump to the next PATCH version
(v0.18.3.0, never MINOR) instead of editing master's v0.18.2.0. When merging master into your branch, master may
bring new CHANGELOG entries above yours — push your entry above master's
latest and verify:

- Does CHANGELOG have your branch's own entry separate from master's entries?
- Is VERSION higher than master's VERSION?
- Is your entry the topmost `## [X.Y.Z]` entry?
- `grep "^## \[" CHANGELOG.md` shows a contiguous version sequence?

If any answer is no, fix it before continuing.

**CHANGELOG is for users, not contributors.** Write like product release notes:

- Lead with what the user can now **do** that they couldn't before. Sell the capability.
- Plain language, not implementation details. "You can now..." not "Refactored the..."
- **Never mention internal artifacts**: plan file IDs, decision tags (D-CX-#, F-ENG-#),
  review rounds, codex findings, subcontractor credits. These are invisible to users.
- Put contributor-facing changes in a separate `### For contributors` section at the bottom.
- Every entry should make someone think "oh nice, I want to try that."

**What to omit:**
- "Codex caught X that the CEO review missed" — private process detail.
- "D-CX-3 split errors/warnings" — tag is meaningless to users; name the feature instead.
- "Fix-wave PR #N supersedes #M" — supersede chains belong in PR bodies, not release notes.
- "215 new cases, 3 decisions applied, 7 reviews cleared" — these are planning-mode metrics.

**What to keep:**
- The user-facing change: what commands exist now, what flag was added, what behavior fixed.
- Numbers that mean something to the user: TTHW, commands that timed out before, detection counts.
- Upgrade instructions: `gbrain upgrade` + any manual step if needed.
- Credit to external contributors when a community PR was incorporated.

## Release restamp

Under [releases per batch](#releases-per-batch) PRs do not restamp: the
release PR stamps, and `release:restamp` refuses. Its renumbering runs on its
own as `bun run migrations:renumber`, and `bun run release:unstamp` converts a
PR stamped the old way. The steps below describe the shared machinery.

`bun run release:restamp` makes a branch next-to-merge in one command. Run it
when your PR is next in the merge line, not earlier: the merge coordinator
merges one PR at a time, so restamping at that moment allocates the version
and migration numbers without races. Preview first with `--dry-run`, which
prints every planned edit, predicted merge conflict, migration renumbering
and the commit it would make, and changes nothing.

**Say to your agent:** *"Restamp this branch onto master, it's next to merge."*

1. Refuses a dirty working tree (commit or `git stash -u` first) and a
   failed fetch (offline: `git fetch origin master`, then rerun).
2. Captures the branch's CHANGELOG entry (the sections above the newest entry
   it shares with master; one entry per branch) and its migration inventory.
3. Merges `origin/master` with a merge commit. Version-only hunks in the stamp
   files, `CHANGELOG.md` and generated files (migration registry,
   `migrations/records.json`, `llms*.txt`, plugin trees, the template repo,
   `bun.lock`) resolve mechanically; any other conflict stops with the file
   list.
4. Sets VERSION to master's `MAJOR.MINOR.(PATCH+1).0` and rewrites every
   required row of the ["Version locations"](#version-locations) table: VERSION,
   `package.json`, the three plugin manifests, the BOOTSTRAP runbook stamp,
   the CHANGELOG entry (re-stamped on top of master's entries with today's
   date), branch-added TODOS lines naming the old version, and every
   `since: 'TBD'` row in `src/core/behavior-change-notice.ts` (development
   branches write their BEHAVIOR_CHANGES rows as TBD; the stamp gives them the
   new version, and a restamp moves the branch's own rows from the old version).
5. Renumbers the branch's own schema migrations (files `origin/master` does
   not have) consecutively from master's latest + 1, in their original order.
   It changes only the filename, the `export const v<NNN>` name and the
   `version:` literal, and proves the rest of the file is token-identical.
   Published migrations are never renumbered or edited; a branch file whose
   payload matches a migration master already published under another number
   (squash-merged or cherry-picked) stops with the `git rm` fix.
6. Regenerates the migration registry, `migrations/records.json` (when the
   branch has migrations), `bun.lock`, the bootstrap template repo and
   everything `bun run regen:all` covers.
7. Lists every line the branch added that still names an old migration number
   (`v209`, `v209-name`, `migration 209`, `schema_version ... 209`,
   `version: 209`) and stops: such a line may mean the moved migration or the
   published one that now owns the number, so it is never rewritten. Edit each
   line (an edited line is not listed again), or pass `--accept-references`
   with `--continue` when a line means the published migration.
8. Runs the drift checks (version stamps and CHANGELOG agree, bootstrap
   stamp, plugin tree, template repo, migration registry and order, no
   `since: 'TBD'` row left: `bun scripts/check-behavior-since.ts --stamped`, and every
   master release heading still in CHANGELOG.md: `bun scripts/check-changelog-headings.ts`), commits
   once as `v<new> chore(release): restamp onto master v<master>`, and prints
   the old-to-new migration mapping with the collision-recovery steps, the
   golden-regeneration reason for the PR body, the PR title and
   `bun run verify`.

Every stop prints what happened, why, and the fix, saves its state, and ends
with `bun run release:restamp --continue` (after you fix it) or `--abort`
(back to the pre-run commit). `--no-commit` leaves the restamp edits staged.
A second run with nothing to change commits nothing. It renumbers source
only and never touches a database: if you applied an old number locally,
follow "Collision recovery" in [TESTING.md](TESTING.md#schema-migration-registry)
(disposable DB: rebuild and replay; retained data: explicit `schema_version`
reconciliation).

**Why stamps are not derived at build time.** Several readers take the
version from committed files with no build step: `bun install -g
github:garrytan/gbrain` installs from source, `gbrain bootstrap status`
compares the BOOTSTRAP runbook stamp with the installed binary, the plugin
manifests and generated trees are published as committed, and `release.yml`
fires on a VERSION change. A build-time value would leave those copies
wrong, so the files stay stamped and one command rewrites them.

**Why migration IDs stay sequential.** A brain records one integer,
`schema_version`, and the runner applies every migration above it in order.
A migration numbered at or below master's latest is skipped forever on
current brains, which `check:schema-migration-order` rejects. Unordered IDs
(timestamps, hashes) would need a per-migration applied-set table and a
bookkeeping migration for every existing brain. Renumbering at merge time,
serialized by the merge coordinator, keeps the counter correct with no
schema change. Build on `release:restamp` rather than a second restamp tool.

## CHANGELOG voice + release-summary format

**IRON RULE: the CHANGELOG describes what the user gets, not how the work
happened.** Nobody reading release notes cares that codex caught a bug, that
the plan went through CEO + eng review, that the migration was originally
numbered v68 and renumbered to v79 during master merge, or that two
review rounds caught architectural mistakes. The reader cares what
`gbrain brainstorm` does and how to use it. If a fact only exists because
of the development process, it does NOT belong in the CHANGELOG.

**Specifically forbidden in CHANGELOG entries:**

- Any mention of review processes (CEO review, eng review, codex review,
  plan-eng-review, outside voice, adversarial review, autoplan, /review).
- "What we caught and fixed before merging" sections. Bugs found pre-merge
  are not changes — they're things that didn't ship.
- Plan file references, plan IDs, plan decision tags (D1, D14, D-CDX-3).
- Migration version drama ("originally v68", "renumbered to v77", "claimed
  by parallel waves") — just say "Migration v79 adds X." If the user
  cares about migration ordering, they read the diff.
- Round counts, finding counts, decision counts ("25 findings across 2
  rounds", "8 architectural decisions", "5/6 expansions accepted").
- Names of internal collaborators ("codex caught", "the reviewer flagged",
  "Claude noticed").
- "Plan + reviews" summary bullets. The plan lives in `~/.claude/plans/`;
  if a future reader wants the backstory they can grep there.
- Any wording that frames a shipped feature as a *recovery* from a planning
  mistake ("the first plan was wrong", "we corrected the approach", "the
  shipped version supersedes the original design").

**Smell test:** read the entry as a stranger who has never touched gbrain.
If any sentence makes them think "why are you telling me this?", cut it.
Every sentence in the release-summary AND in the itemized changes must
answer one of three questions: *What can I now do? How do I use it? What
should I watch for after I upgrade?*

Every version entry in `CHANGELOG.md` MUST start with a release-summary section in
the GStack/Garry voice — one viewport's worth of prose + tables that lands like a
verdict, not marketing. The itemized changelog (subsections, bullets, files) goes
BELOW that summary, separated by a `### Itemized changes` header.

The release-summary section gets read by humans, by the auto-update agent, and by
anyone deciding whether to upgrade. The itemized list is for agents that need to
know exactly what changed.

### Release-summary template

**Iron rule: lead ELI10, get precise after.** The first ~150 words of every entry
must be readable by someone who does NOT know gbrain's internals. No file paths,
no function names, no internal constants, no acronyms (no "RRF", no "knobsHash",
no "MODE_BUNDLES", no "CDX-4"), no jargon that requires reading the codebase to
parse. Lead with the user-visible behavior change, in everyday English, like
you're explaining it to a smart engineer who has never opened the repo.

THEN, once the reader knows what shipped and why they'd care, drill into the
precise details: real file paths, real function names, real config keys, real
numbers. The precision part is required (the entry is also the technical record
of what changed), but it lives AFTER the plain-English lead, never before it.

The shape:

1. **One-line bold headline.** What changed for the user, in human English. No
   jargon. No internal terms. Example good: "Your search stops boosting weak
   pages just because they have a lot of links pointing at them." Example bad:
   "PostFusionOpts gains floorRatio; KNOBS_HASH_VERSION bumped 2→3."
2. **Plain-English opener** (~3-5 sentences). Describe the problem this fixes in
   everyday terms. Pretend the reader has a brain full of meeting notes and
   people pages and wants to know if this release helps them. Concrete example
   beats abstract description.
3. **A "How to turn it on" or "How to use it" section** with paste-ready
   commands. Real flags, real config keys. This is where precision starts.
4. **A "What you'd see in a concrete example" or "The X numbers that matter"
   section** with a table. Use everyday-language column headers ("Page",
   "Match quality", "Has many backlinks?") even when the underlying mechanism
   is technical. The table teaches what the feature does without requiring the
   reader to understand how.
5. **A "What's safe to know about" or "Things to watch" section** for caveats,
   side effects, cache invalidation, mid-deploy notes. Still in plain language.
6. **A "What we caught and fixed before merging" section** if the work went
   through review (CEO/eng/codex/outside-voice). Translate review findings into
   plain English. "We caught a stale-cache bug" beats "knobsHash() did not
   include floorRatio in the v=2 hash input."
7. **`### Itemized changes`** (precision lives here). File paths, function
   names, types, constants, line numbers. This section is for engineers who
   need to know exactly what moved.

Voice rules (apply throughout):
- No em dashes (use commas, periods, "...").
- No AI vocabulary (delve, robust, comprehensive, nuanced, fundamental, etc.) or
  banned phrases ("here's the kicker", "the bottom line", etc.).
- Real numbers, real file names, real commands AFTER the ELI10 lead. Not "fast"
  but "~30s on 30K pages." In the ELI10 lead, "fast enough that you won't
  notice" or "~30 seconds even on a big brain."
- Short paragraphs, mix one-sentence punches with 2-3 sentence runs.
- Connect to user outcomes: "the agent does ~3x less reading" beats "improved
  precision."
- Be direct about quality. "Well-designed" or "this is a mess." No dancing.

**The smell test:** if someone who has never opened gbrain reads the first 150
words and walks away knowing what shipped and whether they care, the entry
passes. If they need to grep the codebase to follow along, rewrite the lead.

**Canonical examples in this CHANGELOG:** v0.35.6.0 (floor-ratio gate, written
ELI10-lead-first), v0.34.4.0 (embed stale fix wave). Use those shapes when in
doubt. Avoid the shape of entries that lead with internal constants or release
mechanics; those exist in older history but should not be the model for new
work.

Source material to pull from:
- CHANGELOG.md previous entry for prior context
- Latest `gbrain-evals/docs/benchmarks/[latest].md` for headline numbers (sibling repo)
- Recent commits (`git log <prev-version>..HEAD --oneline`) for what shipped
- Don't make up numbers. If a metric isn't in a benchmark or production data, don't
  include it. Say "no measurement yet" if asked.

Target length: ~250-350 words for the summary. Should render as one viewport.

### "To take advantage of v[version]" block (required, v0.13+)

After the release-summary and BEFORE `### Itemized changes`, every `## [X.Y.Z]`
entry MUST include a human-readable self-repair block under the heading
`## To take advantage of v[version]`.

Why: `gbrain upgrade` runs `gbrain post-upgrade` which runs `gbrain apply-migrations`.
This chain has a known weak link — `upgrade.ts` catches post-upgrade failures as
best-effort (so the binary still works). When that chain silently fails, users end
up with half-upgraded brains. The self-repair block gives them a paste-ready
recovery path; the v0.13+ `~/.gbrain/upgrade-errors.jsonl` trail + `gbrain doctor`
integration close the loop.

Template (adapt the verify commands per release):

```markdown
## To take advantage of v[version]

`gbrain upgrade` should do this automatically. If it didn't, or if `gbrain doctor`
warns about a partial migration:

1. **Run the orchestrator manually:**
   ```bash
   gbrain apply-migrations --yes
   ```
2. **Your agent reads `skills/migrations/v[version].md` the next time you interact with it.**
   [One sentence on whether headless agents need manual action, or whether the
   orchestrator already handled the mechanical side.]
3. **Verify the outcome:**
   ```bash
   [release-specific verify commands, e.g. `gbrain graph ... --depth 2`]
   gbrain stats
   ```
4. **If any step fails or the numbers look wrong,** please file an issue:
   https://github.com/garrytan/gbrain/issues with:
   - output of `gbrain doctor`
   - contents of `~/.gbrain/upgrade-errors.jsonl` if it exists
   - which step broke

   This feedback loop is how the gbrain maintainers find fragile upgrade paths. Thank you.
```

**Skip this block** for patches that are pure bug fixes with zero user-facing action
(rare). If the release has a schema migration, data backfill, or new feature the
user needs to verify, the block is required.

The v0.13.0 entry in CHANGELOG.md is the canonical example.

### Itemized changes (the existing rules)

Below the release summary, write `### Itemized changes` and continue with the
detailed subsections (Knowledge Graph Layer, Schema migrations, Security hardening,
Tests, etc.). Same rules as before:

- Lead with what the user can now DO that they couldn't before
- Frame as benefits and capabilities, not files changed or code written
- Make the user think "hell yeah, I want that"
- Bad: "Added GBRAIN_VERIFY.md installation verification runbook"
- Good: "Your agent now verifies the entire GBrain installation end-to-end, catching
  silent sync failures and stale embeddings before they bite you"
- Bad: "Setup skill Phase H and Phase I added"
- Good: "New installs automatically set up live sync so your brain never falls behind"
- **Always credit community contributions.** When a CHANGELOG entry includes work from
  a community PR, name the contributor with `Contributed by @username`. Contributors
  did real work. Thank them publicly every time, no exceptions.

### Reference: v0.12.0 entry as canonical example

The v0.12.0 entry in CHANGELOG.md is the canonical example of the format. Match its
structure for every future version: bold headline, lead paragraph, "numbers that
matter" with BrainBench-style before/after table, "what this means" closer, then
`### Itemized changes` with the detailed sections below.

## Version migrations

Create a migration file at `skills/migrations/v[version].md` when a release
includes changes that existing users need to act on. The auto-update agent
reads these files post-upgrade (see `docs/guides/upgrades-auto-update.md`)
and executes them.

**You need a migration file when:**
- New setup step that existing installs don't have (e.g., v0.5.0 added live sync,
  existing users need to set it up, not just new installs)
- New SKILLPACK section with a MUST ADD setup requirement
- Schema changes that require `gbrain init` or manual SQL
- Changed defaults that affect existing behavior
- Deprecated commands or flags that need replacement
- New verification steps that should run on existing installs
- New cron jobs or background processes that should be registered

**You do NOT need a migration file when:**
- Bug fixes with no behavior changes
- Documentation-only improvements (the agent re-reads docs automatically)
- New optional features that don't affect existing setups
- Performance improvements that are transparent

**The key test:** if an existing user upgrades and does nothing else, will their
brain work worse than before? If yes, migration file. If no, skip it.

Write migration files as agent instructions, not technical notes. Tell the agent
what to do, step by step, with exact commands. See `skills/migrations/v0.5.0.md`
for the pattern.

## Migration is canonical, not advisory

GBrain's job is to deliver a canonical, working setup to every user on upgrade.
Anything that looks like a "host-repo change" — AGENTS.md, cron manifests,
launchctl units, config files outside `~/.gbrain/` — is a GBrain migration
step, not a nudge we leave for the host-repo maintainer. Migrations edit host
files (with backups) to make the canonical setup real. Exceptions: changes
that require human judgment (content edits, renames that break semantics,
host-specific handler registration where shell-exec would be an RCE surface).
Everything mechanical ships in the migration.

**Test:** if shipping a feature requires a sentence that starts with "in
your AGENTS.md, add…" or "in your cron/jobs.json, rewrite…", the migration
orchestrator should be doing that edit, not the user.

**The exception is host-specific code.** For custom Minion handlers
(host-specific integrations like inbox sweeps or third-party API scanners), shipping them as a
data file the worker would exec is an RCE surface. Those get registered in
the host's own repo via the plugin contract (`docs/guides/plugin-handlers.md`);
the migration orchestrator emits a structured TODO to
`~/.gbrain/migrations/pending-host-work.jsonl` + the host agent walks the
TODOs using `skills/migrations/v0.11.0.md` — stays host-agnostic, still
canonical.


## Schema state tracking

`~/.gbrain/upgrade-state.json` tracks which recommended schema directories the user
adopted, declined, or added custom. The auto-update agent
(`docs/guides/upgrades-auto-update.md`) reads this during upgrades to suggest new schema additions without re-suggesting
things the user already declined. The setup skill writes the initial state during
Phase C/E. Never modify a user's custom directories or re-suggest declined ones.

## GitHub Actions SHA maintenance

All GitHub Actions in `.github/workflows/` are pinned to commit SHAs. Before shipping
(`/ship`) or reviewing (`/review`), check for stale pins and update them:

```bash
for action in actions/checkout oven-sh/setup-bun actions/upload-artifact actions/download-artifact softprops/action-gh-release gitleaks/gitleaks-action; do
  tag=$(grep -r "$action@" .github/workflows/ | head -1 | grep -o '#.*' | tr -d '# ')
  [ -n "$tag" ] && echo "$action@$tag: $(gh api repos/$action/git/ref/tags/$tag --jq .object.sha 2>/dev/null)"
done
```

If any SHA differs from what's in the workflow files, update the pin and version comment.

## GitHub releases (binary assets + self-update) — #3521

`.github/workflows/release.yml` publishes a GitHub release automatically for
**every VERSION bump that lands on master** (trigger: push to master touching
`VERSION`, plus `workflow_dispatch` for a manual first run or repair). No
manual tag push is part of the ship flow — the workflow reads `VERSION` (the
single source of truth), mints tag `v<VERSION>` at the pushed commit, titles
the release the same, uses that version's `CHANGELOG.md` entry as the notes,
opened by one line per folded changelog fragment with the pull request that
added it (`scripts/changelog-entry.sh --pr-list`; falls back to a CHANGELOG
link if the entry is missing), and attaches the compiled binaries. Every one is published as a
pre-release; only the stable release is GitHub's "Latest" ([Which release GitHub
calls Latest](#which-release-github-calls-latest)).

The executable build job pins Bun 1.4.4, the first release with the Brotli fix
for CVE-2026-111497 (#7373): a standalone binary embeds the Bun it was built
with, so never pin a build below it. The job verifies the Darwin artifact with
strict native `codesign` before publishing it. A source merge does not repair
already-published bad binaries; an affected release needs its own explicitly
approved recovery and asset verification. The template and plugin publishing
jobs pin the same Bun version.

The executable build compiles with `--bytecode --format=esm` (the same flags
sit in `bun run build` and `build:all`), so a binary starts from a stored
parse of its bundle instead of parsing it on every command. Plain `--bytecode`
builds CommonJS, which cannot hold top-level await, so `--format=esm` stays
with it. `bun scripts/check-bytecode-parity.ts`, a step in the Test workflow's
verify job, builds the release compile line for the host with and without the
two flags and requires the same stdout, stderr and exit code from a fixed set
of commands on a temporary PGLite brain; only clock, ids and timings are
masked. Installs through `bun install -g` run the source and are unaffected.

### Offline ML-DSA-65 release signing & key-pinning runbook

`.github/workflows/release.yml` generates a canonical sorted `SHA256SUMS`
manifest covering all nine release assets in its isolated `sign` job (running in
the `release-signing` GitHub environment with `contents: read`, no `id-token`,
and no `bun install`), signs it with Bun 1.4.4's built-in FIPS 204 `ML-DSA-65`
(`scripts/release-sign-mldsa65.ts`), verifies the signature against
`src/core/release-mldsa65-keyring.json` before upload, and publishes
`SHA256SUMS` and `SHA256SUMS.mldsa65.sig` alongside Sigstore build provenance.
Standalone binaries verify `SHA256SUMS` + `SHA256SUMS.mldsa65.sig` offline in
`src/core/binary-self-update.ts` before unpacking, `chmod +x`, or swapping.

**Rollout & 1-step secret provisioning (zero downtime):**

1. **Generate the keypair locally** (the private key is written with mode `0600`
   and never printed to stdout):
   ```bash
   bun scripts/release-keygen-mldsa65.ts \
     --out-private ~/.secrets/gbrain-release-mldsa65.pem \
     --key-id gbrain-release-2026-01 \
     --not-before <next-release-version>
   ```
2. **Create the `release-signing` GitHub environment restricted to `master`**
   (Settings → Environments → `release-signing` → Deployment branches: Selected
   branches → `master`) and upload the private key secret:
   ```bash
   gh secret set GBRAIN_RELEASE_MLDSA65_PRIVATE_KEY \
     --repo garrytan/gbrain \
     --env release-signing < ~/.secrets/gbrain-release-mldsa65.pem
   ```
   (Staging the secret before pinning the public key is safe: while
   `src/core/release-mldsa65-keyring.json` has no `active` keys and
   `vars.GBRAIN_REQUIRE_MLDSA65_SIGNING` is not `true`, releases continue to
   publish `SHA256SUMS` unsigned without failing.)
3. **Pin the printed public key entry** in `src/core/release-mldsa65-keyring.json`
   (setting `enforcedFromVersion` to the next release version — mandatory
   whenever one or more keys are pinned — and adding the `active` key object)
   in a follow-up PR. Once that PR lands, CI fails closed if
   `GBRAIN_RELEASE_MLDSA65_PRIVATE_KEY` is missing or mismatches the pinned
   key, and new binaries require offline ML-DSA-65 verification for all releases
   at or above `enforcedFromVersion` while retaining Sigstore fallback for
   historical pre-enforcement tags.

**Key rotation & emergency revocation:**

- **Planned rotation without stranding offline or `stable` clients
  (offline key endorsement + dual-signed overlap):**
  1. Generate `K2` with an offline ML-DSA-65 endorsement signed by `K1`
     (`bun scripts/release-keygen-mldsa65.ts --out-private <k2.pem> --key-id <k2-id> --not-before <v> --endorse-with <k1.pem> --endorse-issuer-key-id <k1-id>`),
     add `K2` (`status: "active"`) and the public `key_endorsement` into
     `src/core/release-mldsa65-keyring.json` (`endorsements` array), and mark
     `K1` as `status: "retiring"` with `notAfterVersion` covering the overlap
     window (at least one promoted `stable` release, never alpha-only).
  2. In the `release-signing` environment, set
     `GBRAIN_RELEASE_MLDSA65_PRIVATE_KEY` to `K2` and optionally set
     `GBRAIN_RELEASE_MLDSA65_ADDITIONAL_PRIVATE_KEY` to `K1` (with optional
     `vars.GBRAIN_RELEASE_MLDSA65_KEY_ID` /
     `vars.GBRAIN_RELEASE_MLDSA65_ADDITIONAL_KEY_ID`). CI embeds the public
     `key_endorsements` chain in `SHA256SUMS.mldsa65.sig`, fails closed if an
     explicitly configured co-signer is missing or if a `K1`-only client would
     reject the release, and lets even long-offline clients bridge from `K1` to
     `K2` in a single verified offline hop after the overlap window closes.
  3. Once the overlap window ends past `K1.notAfterVersion` (including promoted
     `stable` releases), clear `GBRAIN_RELEASE_MLDSA65_ADDITIONAL_PRIVATE_KEY`
     (and `GBRAIN_RELEASE_MLDSA65_ADDITIONAL_KEY_ID`); keep the public `K1 -> K2`
     endorsement in `endorsements` while `K1` clients remain supported.
- **Revoke a compromised key:** change its `status` to `"revoked"` in
  `src/core/release-mldsa65-keyring.json` and remove any `endorsements` entries
  referencing it (keep the key entry itself so clients return `pq_key_revoked`
  unambiguously by both `key_id` and SPKI digest). Because `enforcedFromVersion`
  is mandatory whenever keys are pinned, revoking the last active key always
  fails release publication closed until a replacement active key is pinned and
  provisioned. Clients pinned only to a revoked key intentionally fail closed
  (`pq_key_unknown` / `pq_key_revoked`) and recover by reinstalling via
  `scripts/install.sh` or `bun install -g github:garrytan/gbrain#stable`.

**Scope boundary:** the ML-DSA-65 signature and Sigstore build-provenance
attestation both authenticate built release artifacts against the release tag;
moving channel discovery pointers (`latest-stable` via HTTPS `VERSION` and
`stable` via Git refs + HTTPS promotion evidence) and initial shell downloads
via `scripts/install.sh` are not Sigstore-attested promotions. Once a running
binary enforces ML-DSA-65, self-update refuses unauthenticated rollbacks across
the enforcement floor to unsigned pre-enforcement binaries
(`pq_signature_missing`), alpha self-updates skip downgrades when already
running a newer build (`already_newer`), and an interprocess lock prevents
concurrent updaters from clobbering a newer binary (`concurrent_newer`).

### Release CI gate

The `ci-gate` job (`scripts/release-gate.ts`) holds build, publication and the
`latest-stable` move until the push-to-master runs of Test and E2E Tests both
succeed on the release commit, and both jobs of `macos-validation.yml` have
passed on its code. The macOS jobs run nightly, not on a merge
([ci-event-parity.md](ci-event-parity.md#macos-runners)), so start them on the
release branch before it lands:
`gh workflow run macos-validation.yml --ref release/<version>`. That run counts
when only `CHANGELOG.md`, `changelog.d/` and Markdown files under `docs/` differ
between the commit it tested and the release commit.

- **No macOS run, or a red one:** nothing is published, and the job says which.
  Without a run, start one on `master` while its HEAD is the release commit. A
  frozen machine gets `gh run rerun <id> --failed`. When it is green, re-run the
  Release run. While the run waits for a free Mac, the job waits and says so.
- **Failed run:** nothing is published and the job fails with the run and the
  master-red issue. When the failure is outside the release commit (a flake),
  re-run the failed run, then re-run the Release run (`gh run rerun <release
  run id>`), which gates the same commit; otherwise land the repair and open
  the next release.
- **Cancelled or skipped run:** nothing is published and the job fails with
  `gh run rerun <id>`. Between releases many master commits share one VERSION,
  so the gate never follows to a later commit.
- **Title the release pull request `v<VERSION> release`.** `Test` and
  `E2E Tests` run one at a time on `master` pushes: one run finishes, one more
  waits, and a newer push replaces the waiting one. A commit whose subject
  starts with `v0.`, `v1.` or `Release v` is keyed by its own SHA, so nothing
  replaces its runs. So is a re-run.
- **Backfill:** `gh workflow run release.yml --ref master` gates and publishes
  master HEAD's VERSION only while HEAD is the release commit (the
  first-parent commit that last changed VERSION): between releases a later
  commit carries the same VERSION with unreleased changes, so the gate then
  refuses and names the re-run of the release commit's push Release run.
  Other refs are refused.
- **Release dry run (gbrain binaries, Rust engine):**
  `gh workflow run release.yml --ref <branch> -f dry_run=true` runs the `build`
  and `engine` jobs from that branch: the darwin-arm64 and linux-x64 gbrain binaries are
  compiled and pass every smoke step, then each runs from an empty directory
  with a fresh home, as a downloaded install does (`--version`,
  `init --pglite --no-embedding`, `doctor --json`). The Rust engine's four
  programs are built and tried on their platforms. It publishes nothing:
  ci-gate and every publishing job are skipped, no attestation is made, and it
  runs in its own concurrency group. Without the input the dispatch is the
  backfill above.
- The gate waits up to 110 minutes, then fails naming the re-run of the
  Release run.
- **Reused push run:** a push run that reused a passed full-suite run of its
  exact tree ([master-push reuse](ci-event-parity.md#master-push-reuse))
  publishes only with a readable `reuse.json` naming the same workflow, the
  push head and a valid source run. The gate prints the reused run per
  workflow and writes `test_reused_run_id` / `e2e_reused_run_id` (empty when
  that workflow ran in full); the `ci-gate` job exposes both as outputs.

### The `latest-stable` tag

The **final step of the release job** runs `scripts/release-pointer-guard.ts`
before moving `latest-stable` to the gated release commit with a conditional
lease (`git push --force-with-lease="refs/tags/latest-stable:<observed-oid>" origin "${RELEASE_SHA}:refs/tags/latest-stable"`).
The template and plugin jobs repeat the check and push with
`--force-with-lease` against their own observed raw ref OID, even on a
failed-jobs-only retry. Each job verifies the gated release commit's `VERSION`
through the API and builds its floor from `latest-stable`, `stable`, and the
target distribution branch's published version (`codex-plugin` or
`$TEMPLATE_REPO:main`), so a missing or rolled-back `latest-stable` tag still
cannot let an older repair overwrite newer distribution branches. An explicit
must-be-absent lease (`<ref>:`) is emitted only during verified bootstrap; any
intervening ref update, API error, unreadable version, or commit-subject vs
manifest/stamp mismatch fails closed with no unconditional fallback or blind
retry (repair the branch head or re-run failed jobs once resolved; if the
`release` job fails after assets upload, manually advance `latest-stable` only
after checking the live floor and note that dependent template, plugin, and soak
jobs were skipped). GitHub Actions re-runs (including failed-jobs-only re-runs)
execute the workflow revision from the original release commit, so releases cut
before this guard landed still run the older unconditional pushes and must be
repaired with an asset-only `gh release upload` instead of re-running the
workflow.

The plugin job pushes two branches in one atomic push: `codex-plugin`, the
plugin tree Claude Code clones, and `codex-plugin-git`, the same tree as a git
repository made of plain files (`scripts/assemble-plugin-git.sh`), which Codex
clones from raw.githubusercontent.com. The checks above read `codex-plugin`;
the other branch only moves with it. Never delete `codex-plugin-git`: every
Codex plugin updates from it.

`latest-stable` is the alpha channel's ref: the alpha update check follows it,
and so does anyone who pins it by hand. New users start on the `stable` tag
instead ([Stable channel promotion](#stable-channel-promotion)): the README paste
block, the `BOOTSTRAP_FOR_AGENTS.md` fetch URL and
`bun install -g github:garrytan/gbrain#stable` name it (`INSTALL_REF` in
`src/core/install-ref.ts`), and only the stable promotion moves it. Both refs
move only to a release whose assets already published, so neither has a 404
window. `scripts/check-bootstrap-tag.sh` and `bun run check:install-ref` keep the
entry docs pinned to `INSTALL_REF` and refuse `latest-stable` there.

Because it moves ONLY after binaries + provenance attestation have fully
published, a half-built release never advances it. If the tag-advance step
alone fails, re-advance by hand only after verifying the release is still
at or above the live floor (a full workflow re-run skips complete releases).
Prefer a conditional `--force-with-lease` push using the current raw OID from
`git ls-remote origin refs/tags/latest-stable` (matching the workflow; unlike
the automated step, a bare `+` refspec is an unconditional manual override
that bypasses the lease check):

```bash
git push --force-with-lease="refs/tags/latest-stable:<observed-oid>" origin "refs/tags/v<VERSION>^{commit}:refs/tags/latest-stable"
```

### Which release GitHub calls Latest

release.yml publishes every batch release with `prerelease: true` and
`make_latest: false`, so the Releases page and its Latest badge point at the
release installs follow. Each promotion (`scripts/promote-stable.ts`, from the
promote dispatch or the daily check) ends by marking the promoted release
Latest and clearing its pre-release flag. A forward promotion also replaces its
notes with a short summary of the behaviour changes since the previous stable
(`upgradeSummary()` in `src/core/upgrade-summary.ts`, the same summary
`gbrain post-upgrade` prints, left out when it alone would not fit), then every
CHANGELOG entry since it, newest first; the oldest entries drop with a link to the full CHANGELOG once the notes would pass
GitHub's 125,000-character limit. When the newest entry alone is too
long, its beginning stays and the link leads to the rest. A rollback keeps the notes.

A forward promotion never moves Latest to an older release than the one it
marks now, because binaries released before this rule download
`releases/latest` as their update. So during the changeover Latest stays on
the newest release published before the rule, until stable passes it; that
promotion sets Latest, and from then on Latest is stable. `backfill` should
not be needed. A hand re-run of release.yml that would republish the current
stable release as a pre-release refuses; upload missing assets with
`gh release upload` instead.

Nothing that installs or updates gbrain reads GitHub's Latest: `#stable` and
`gbrain upgrade` follow the `stable` tag and its record; the alpha channel
(binary self-update included) reads `VERSION` at `latest-stable` and fetches
that exact release; the upgrade matrix counts pre-releases as releases; the
macOS signature check resolves its tag from `latest-stable`. Anyone who
downloads from `releases/latest` by hand now gets the stable release, about a
day behind the newest. People who watch the repository for releases are still
notified of pre-releases: GitHub has no setting to skip them.

`scripts/release-channel.ts` handles GitHub release state outside a promotion;
each command prints its plan and writes nothing without `--apply`:

- `backfill`: every published release newer than the current stable becomes a
  pre-release and the stable release becomes Latest with rolled-up notes. It is
  also the repair when a promotion moved `stable` but could not mark it Latest
  (the refusal names it).
- `undo`: every pre-release goes back to a normal release and the newest release
  becomes Latest, as before this rule. Revert the workflow change with it.
- `preview-promotion [--version <v>]`: the release a promotion would make
  Latest and the notes it would write.

### Stable channel promotion

The stable channel, the clients' default since GBRA-224, is a slower ref than
`latest-stable` (the alpha channel): a release reaches it only after the
production-shaped soak passed on its exact git tree. A
maintainer promotes with `.github/workflows/promote-stable.yml`
(`scripts/promote-stable.ts`), or the scheduled
[daily stable check](#daily-stable-check) promotes by rule; manual promotions and
rollbacks go through the same dispatch:

```bash
gh workflow run promote-stable.yml -f version=<VERSION> \
  -f soak_run_url=https://github.com/<owner>/<repo>/actions/runs/<run id>
```

- **Refs.** `refs/tags/stable` is an annotated tag on the promoted release
  commit, moved only by this workflow. Clients peel it (`refs/tags/stable^{}`)
  and take the `v<VERSION>` tag on that commit. The same push commits the
  evidence record `stable.json` (the tag fields plus `known_bad` and
  `not_promotable`) to the
  `stable-record` branch; clients read only that file and refuse a record
  without its evidence (`stable_invalid`, `src/core/stable-channel.ts`).
  `refs/tags/stable-v<VERSION>` is an immutable annotated record created on a
  version's first promotion and never moved or deleted. Both carry the same
  message: a title line (`gbrain`, then `stable channel: v<VERSION>`), then one
  `key: value` line each for `version`, `commit`, `tree`, `soak_run`,
  `scoreboard`, `matrix_run` (only when the promotion named one; `stable.json`
  always has the key, `null` without one), `install_canary` (the install
  canary's status description, or `waived: <reason>`; absent on a rollback,
  `null` in `stable.json`), `promoted_by`, `promoted_at` (UTC), `previous`
  (`none` on the first promotion), `rollback` and `reason` (`-` when
  empty).
- **Inputs.** `version` (an existing `v<VERSION>` release tag),
  `soak_run_url` (the soak's Actions run URL, optionally
  `/attempts/<n>`), `matrix_run_url` (optional for a maintainer: a green
  upgrade matrix run on this release, see below), `scoreboard_url` (optional,
  defaults to the run URL),
  `rollback` (default false), `reason` (required with rollback) and
  `withdraw` (versions added to the carried-forward `known_bad` list;
  clients on one are offered the current stable, even when older), and
  `not_promotable` with `not_promotable_reason` and `not_promotable_fixed_in`,
  and `not_promotable_remove` (see below), and `canary_waiver` (optional:
  why to promote a release the install canary failed or has not tested yet).
- **Not promotable.** A release can soak clean and still be bad, when the
  evidence comes from outside the soak (a regression found on a large brain,
  say). Record it so the daily check never soaks or promotes it: dispatch this
  workflow for the current stable version and its own soak run (the re-record
  path: stable stays on its release and only its tag message changes), with `not_promotable` set to the bad versions,
  `not_promotable_reason` saying why and `not_promotable_fixed_in` naming the
  newer release that fixes them. The list is carried forward on every later
  record, and `promote()` refuses a release on it. Clients never read it, so
  unlike `withdraw` it offers nobody a different release. To take a release
  off the list (one listed by mistake), pass it in `not_promotable_remove` the
  same way. A reason is at most 500 characters (link the evidence), and a
  record larger than clients accept (64 KiB) is refused before anything is
  pushed. Use `withdraw` only for a release that was stable, so its installs
  move off it:

  ```bash
  gh workflow run promote-stable.yml -f version=<current stable> -f soak_run_url=<its soak run> \
    -f not_promotable=<v1>,<v2> -f not_promotable_reason='<why>' -f not_promotable_fixed_in=<fix release>
  ```
- **Who.** Only an actor with the admin or maintain role; anyone else is
  refused. The one exception is the scheduled daily check below.
- **Soak run.** The run must belong to this repository, be completed with
  conclusion `success`, and run the workflow file named by the
  `STABLE_SOAK_WORKFLOW` repository variable (`production-soak.yml`, not the
  `production-soak-schedule.yml` scheduler; Settings → Secrets and
  variables → Actions → Variables; a bare file name like `soak.yml` or the
  full `.github/workflows/soak.yml` path). With the variable unset, every
  promotion is refused.
- **Upgrade matrix run.** When `matrix_run_url` is given, it must be a
  completed run of `.github/workflows/upgrade-matrix.yml` from master's harness
  (a schedule or dispatch run, not a pull request's), with the full from-version
  set and no fault injection, whose `upgrade-matrix-receipt` artifact names this
  release's tag, commit and tree and was written by that run's own commit, and
  it must be green; a red or foreign run is refused
  (`scripts/stable-matrix.ts` `judgeMatrixRun`). A maintainer may promote
  without one, for example past an upgrade break the matrix found: the record
  then says `matrix_run: null` and names the maintainer as `promoted_by`. A
  scheduled promotion always names one.
- **Install canary.** The install canary installs each release tag into every
  supported agent harness and reports by posting a commit status with context
  `gbrain/install-canary` on the tag's commit: `success` when the release is
  promotable, `failure` when a failure blocks stable, `pending` when its job
  starts. The description starts with the tag, as `v<VERSION> run <run id>: pass`
  or `v<VERSION> run <run id>: fail <harness,...>`, and the newest status wins
  (`scripts/stable-canary.ts` `judgeCanary`). Only statuses posted by an account
  on the `STABLE_CANARY_POSTERS` repository variable count (comma-separated
  GitHub logins, `capy-ai[bot]`, the account the canary posts as, when
  unset), so the list can change with no
  workflow edit; a status from anyone else, or naming another tag, is ignored.
  A release with no counted status, or whose newest one is `pending` (a job
  that died leaves one behind), is not tested yet. A forward promotion of a
  release the canary failed or has not tested yet is refused unless a
  maintainer passes `canary_waiver`, which the record keeps as
  `install_canary: waived: <reason>`; a scheduled promotion never takes a
  waiver. A real rollback (to an older release, or back to one that was stable
  before) is not checked; `rollback=true` on a newer release that was never
  stable is. Every page of the commit's statuses is read, and if they cannot be
  read the run refuses, so re-run it. Both workflows need `statuses: read`.
- **Published release.** The tag's `VERSION` file must say the version, and
  its GitHub release must exist and not be a draft, so binary clients can
  fetch the stable release.
- **Exact tree.** The soak run's head commit must have the same git tree as
  the release tag. A soak of another tree is refused with both trees and the
  run's head commit, even when the version string matches; soak the release
  itself, then promote that run.
- **Ordering and rollback.** The version must be newer than the current
  stable (numeric 3- or 4-part comparison). Promoting the current stable
  again leaves stable where it is: it writes `stable.json` when the published record does
  not already name that release (see the backfill below), and is a no-op
  refusal otherwise. `rollback=true` with a `reason` moves stable to an older
  release, or back to one promoted before (its record tag already exists and
  is kept; without rollback an existing record tag is refused).
- **One atomic push.** The record tag, `stable` and the `stable-record`
  branch land together or not at all, `stable` and `stable-record` leased on
  the values the run read, so a concurrent move fails
  the run instead of being overwritten and a failed push leaves nothing to
  clean up before the re-run. The `promote-stable` concurrency group runs one promotion at a
  time. The run's step summary lists the version, commit, tree, soak run,
  scoreboard, previous stable and rollback reason.
- **Record backfill (one time, GBRA-346).** Promotions made before this
  script wrote the evidence record moved `stable` with no `stable.json`,
  and a client that has the stable channel reads only the record, so it
  would report `stable_missing`. The backfill is automatic on the first
  scheduled run of the [daily stable check](#daily-stable-check) after the
  channel client lands: when `stable.json` is missing or names another
  commit than `stable`, that run writes the record for the current stable
  and stops. The manual dispatch still works, for example to write the
  record before the first release with the channel client publishes:

  ```bash
  git fetch --tags --force origin
  git for-each-ref --format='%(contents)' refs/tags/stable   # version: and soak_run: lines
  gh workflow run promote-stable.yml [--ref <branch with this script>] \
    -f version=<that version> -f soak_run_url=<that soak_run>
  ```

  The run re-checks the release and the soak run, requires the tag message to
  name the same release, tree and soak run, writes `stable.json` from it
  (`known_bad` carried forward, `withdraw` accepted) and pushes only the
  record branch, leasing `stable`; with a list edit it also pushes the rewritten tag
  message. Running it from a branch before
  the client merges is safe: older clients never read the record. A record
  that already names the current stable makes the run a no-op refusal.
  Every later promotion, manual or scheduled, writes the record itself.

- **Workflow files.** The run pushes `stable` with GitHub's own token. For every
  file in `.github/workflows/` that differs between the release and master,
  GitHub looks something up, and it refuses the push after about 5 seconds with
  "Unable to determine if workflow can be created or updated due to timeout".
  Measured on December 25, 2026, with pushes like a promotion's: up to 4
  differing files worked every time, 5 worked 2 of 8 times, and 7 or more never
  worked. The run logs the number before it pushes, tries again up to twice
  after exactly this refusal, and changes nothing if it stays refused. So while
  a published release waits for stable, merge a workflow change only if at most
  4 files differ afterwards:

  ```sh
  git fetch origin master --tags
  git diff --name-only v<version> origin/master -- .github/workflows
  ```

  Past that, promote the next release instead. A rollback has the same limit,
  so an old release with many differing files cannot become stable again this way.

<a id="daily-stable-check"></a>
### Daily stable check

`.github/workflows/stable-daily.yml` (`scripts/stable-daily.ts`) runs at 05:17, 13:17, 15:17,
16:17, 17:17, 18:17, 19:17 and 21:17 UTC and keeps stable between one day and one week behind
what matters. The later runs move stable the same day when the last move, made after 13:17,
still held the 13:17 run back:

- **Reason first.** It acts only when a merged PR labelled `stable:important` is in a
  published release but not in stable, or stable is more than 7 days old and
  a newer release exists (the weekly floor). Otherwise it does nothing. The
  merge lane sets the label at merge on a security fix, a data-loss fix or a
  fix for a regression in a release that is on stable (on a train PR, the
  train carries it); a label added after the merge counts too. Anything else,
  a regression only alpha has or a fix that unblocks one setup included, rides
  the weekly floor unless a maintainer promotes by hand. The rule: an
  important fix reaches stable at the first check once it passes the full gate and
  soak and stable has not moved that UTC day or for 23 hours; everything else rides a weekly cut; stable never sits more than seven
  days behind gated changes on master. It finds those PRs with GitHub's
  search, so the workflow's token needs `pull-requests: read`; each run logs
  how many labelled PRs the search returned, and if the search sees no merged
  PR at all the check stops red and names that permission.
- **Soak first.** The candidate is the newest release newer than stable whose
  commit is on master and whose exact tree passed a successful
  `STABLE_SOAK_WORKFLOW` run with the integrity gates (`privacy_leaks`,
  `read_errors`, `version_skew`, `residents_alive`, `session_refusals`)
  passing in every cell and the [search speed gate](#search-speed-gate)
  passing in the 2 ms cell; the other latency gates stay record-only. The soak must be
  the full default one: both the 65 ms and 2 ms cells, at least 2 hours each,
  on the requested 600,000-page fixture, with privacy probes run and none
  erroring, so a smaller smoke dispatch never qualifies. On the important-only path the candidate must contain the fix.
  A release that was stable before (its `stable-v<version>` record tag exists,
  so it was promoted and rolled back) or that `stable.json` lists in `known_bad`
  or `not_promotable` is skipped, logged, and never promoted or soaked by the
  schedule, on the important path and the weekly floor alike; a maintainer
  re-promotes it by hand if it should return.
  It is promoted through the same `promote()` as a manual promotion, so every
  check above still applies and the record's `promoted_by` is
  `schedule (.github/workflows/stable-daily.yml)` with the reason in `reason`.
  With no qualifying soak it dispatches one soak on the newest release's tag
  (never while another soak runs, and never after a soak on any newer release
  failed to qualify: then a maintainer decides, and the check warns once stable
  is past the weekly floor), and a later run promotes it.
- **Upgrade matrix next.** The soaked candidate also needs a green
  [upgrade matrix](ci-upgrade-matrix.md) run on its exact tag and tree: a
  schedule or dispatch run of master's harness with the full from-version set
  (which includes every stable release in the window), checked as under
  "Upgrade matrix run" above and again by `promote()`, and recorded as
  `matrix_run`. With no run yet it dispatches one on the candidate's tag
  (`upgrade-matrix.yml` on master, `candidate=v<version>`), unless a matrix run
  is active, and a later run promotes; when it dispatches a soak on the
  newest release it dispatches the matrix on that release too. A red or
  foreign run holds stable with a warning and is never re-dispatched by the
  schedule: a maintainer fixes the break or promotes by hand.
- **Install canary last.** The candidate also needs the install canary's pass
  on its release commit, checked as under "Install canary" above and again by
  `promote()`, and recorded as `install_canary`. A release the canary failed is
  skipped right after its soak, before its upgrade matrix is dispatched or
  judged, and logged, and an older qualifying release is promoted instead. When the
  newest release has no soak yet, the soak is dispatched on it as usual. When it
  has one and no release qualifies, a candidate the canary has not tested yet
  makes the run wait (`waiting`, naming the version: "v<VERSION> is not tested
  yet") with nothing dispatched or pushed, and a later run promotes once the
  canary passes it; past the weekly floor that wait also raises a warning, so a
  stopped canary is noticed. A candidate only the canary failed holds stable with
  a warning until a maintainer fixes it or promotes by hand with `canary_waiver`.
- **Upgrade breaks hold.** While the matrix's own break issue is open (the
  one the nightly run opens with the `<!-- gbrain-upgrade-matrix:nightly -->`
  marker; another issue with the `upgrade-break` label holds nothing), the
  check holds stable, the weekly floor included, and dispatches nothing. The
  one way past it on the schedule is a released `stable:important` fix whose
  `changelog.d` fragment says `important: security` or `important: data-loss`,
  on a candidate whose matrix run fails on no from-version the issue names
  (its `red-from` line) and on nothing else; the record's `reason` names the
  excused from-versions. Everything else waits for the nightly run to close
  the issue, or for a maintainer's promotion.
- **At most once a day.** Stable moves forward at most once per UTC day. The next move
  opens at the later of 23 hours after the last one (`MIN_HOURS_BETWEEN_PROMOTIONS` in
  `scripts/promote-stable.ts`) and the start of the next UTC day. It is 23 hours and not 24 so
  the 05:17 check can move stable every day even when a run starts up to an hour late.
  No fix is exempt, and a maintainer's promotion through `promote-stable.yml` is held
  to it too. The hours count from the last forward move in the history of the
  `stable-record` branch, which every move adds a `stable.json` to. Each promotion
  re-reads that branch from GitHub just before it moves the tag, and its push is
  refused when `stable` or the branch changed after that. Moving back to an older
  release is not limited and does not count. Restoring a release that was stable
  before is not limited either, but it starts the limit again. `rollback=true` on a
  newer release that was never stable is held to the limit. A release that qualifies
  too soon waits, and the first check after the limit chooses again, newest first; until
  then the check still starts a missing soak on the newest release. A `stable.json` in that history without a
  readable `version` and `promoted_at` refuses the promotion.
- **Missing record branch.** While `stable` exists but `stable-record` is missing or
  cannot be fetched, every forward move is refused, `rollback=true` on a newer release
  included; a rollback to an older release still works. If the branch was deleted, restore
  it before the next daily check, which otherwise starts a new record from the stable tag, or
  stops when the tag says releases were withdrawn or barred:
  1. Open the repository's Activity page, filter it on `stable-record` and copy the last
     commit the branch had before it was deleted. `origin/stable-record` in a clone may be
     out of date, so do not take the commit from there.
  2. Run `git fetch origin <commit>`, then `git push origin <commit>:refs/heads/stable-record`.
  3. Check that the stable tag's message (`git fetch origin
     +refs/tags/stable:refs/tags/stable && git for-each-ref --format='%(contents)'
     refs/tags/stable`) has a `lists:` line. The daily check then compares both lists for you.
     Without that line, compare `known_bad` and `not_promotable` in `git show
     <commit>:stable.json` with the inputs of the newest `promote-stable.yml` runs yourself.
  4. Put missing entries back by promoting the current stable again with the soak run its tag
     names and all missing `withdraw` and `not_promotable` versions in one run.
- **Outdated record.** Each promotion writes the stable tag and `stable.json` together, so
  the newest record names the same version and `promoted_at` as the tag's message. The tag's
  `lists:` line is a checksum of the versions in `known_bad` and `not_promotable`; adding or
  removing one rewrites the tag's message in the same push, and stable keeps its release commit and
  promotion time. A tag from before this line existed gets one from the next promotion or list
  edit. When the record and the tag differ, the daily check stops with an error and writes
  nothing, and every forward move is refused; a rollback to an older release still works. The
  usual cause is a `stable-record` restored from an outdated copy: restore its last commit
  with the steps above. If that commit is lost, promote the current stable again with the soak
  run its tag names and every `withdraw` and `not_promotable` version the outdated copy lacks.
  The run writes nothing until the lists match the tag's checksum again; the log of the last
  run that wrote the record prints both lists and the record's commit.
  That, like a rollback, writes a new record on top of the outdated one with `history_gap:
  true`, and the run warns. A rollback written that way starts the once-a-day limit from its
  own time, because the promotion before it is unknown.
- **Who.** A schedule event runs only the workflow file as merged on the
  default branch, so a scheduled run promotes by rule without a maintainer. A
  manual dispatch defaults to `dry_run` (report only); `dry_run=false` needs an
  admin or maintainer before it dispatches a soak or promotes. It shares the `promote-stable` concurrency group, so it
  never races a manual promotion.
- **Record first.** Before the reason check, when `stable.json` is missing, it writes the record for the current
  stable from the stable tag's message through the same re-promotion path as
  the manual backfill (no tag moves; release, exact tree, soak run and leases
  checked; `known_bad` carried forward) and stops; a dry run reports
  `would: backfill the record for v<version>`. A record that already names
  stable changes nothing. The kill switch and a rollback pause skip it.
- **Stop it.** Set the repository variable `STABLE_AUTO_PROMOTE=off` (Settings →
  Secrets and variables → Actions → Variables). It also pauses by itself while
  the current stable record says `rollback: true`, until a maintainer promotes by
  hand.
- **Roll back.** Dispatch `promote-stable.yml` as a maintainer with `version` set to the
  previous stable (`git tag --list 'stable-v*' --sort=-creatordate`, or the
  record's `previous` field: `git show stable --no-patch`), `soak_run_url` set to the
  soak run in that version's record tag, `rollback=true`, a `reason` and `withdraw`
  set to the version you are rolling back from. `withdraw` puts it on the record's
  `known_bad` list, so clients that already installed it are offered the previous
  stable. Without it they stay on the bad release, because clients on stable never
  downgrade on their own. The daily check stays paused until the next manual
  promotion.

<a id="search-speed-gate"></a>
### Search speed gate

Releases carrying an `important:` changelog fragment or an unpromoted merged
`stable:important` PR get an immediate production soak on their tag from
`release.yml`'s `soak` job right after publication; routine batch releases are
soaked once a day at 22:17 UTC by `production-soak-schedule.yml` (which
dispatches the newest unsoaked release tag newer than `stable`, 7 hours before
`stable-daily.yml`). Before skipping a tag, `production-soak-schedule.yml`
verifies full 2-cell soak shape and promotion gates from uploaded scoreboards,
ignores non-production/1-cell smoke runs (passing or failing), fails closed if
run evidence cannot be read, and exits non-zero when the newest completed
release-tag production soak failed or timed out so `nightly-watch.yml` (which
watches `Production soak schedule`) tracks the incident. After each cell's
soak, `scripts/bench/production-soak/search-gate.ts` measures warm search on
that cell's 600,000-page brain the way a remote MCP caller sees it:

- **State.** It first parks 9,400 upgrade rows on image pages: queued
  `protocol_activation` rebuilds that only an operator clears, which a brain
  upgraded across migration v153 keeps and a fresh soak load never has. The
  warm-search regression of v0.60.723.0 to v0.60.759.0 cost about 2 s per
  search only in that state, so the soak's own search numbers never moved.
- **Measure.** With Postgres JIT on (the stock default) and then off, a fresh
  `gbrain serve` runs 5 warm-up and 60 timed searches from a fixed query list
  (mock embedding 200 ms and rerank 300 ms, like real providers).
- **Judge.** Each arm fails when p50 reaches 2 s or p95 reaches 3 s, when a search fails, or
  when p50 (p95) is both 1.5 times and 250 ms (400 ms) above the last release
  whose soak passed this gate with the same settings, read from that run's
  artifact. A failing arm is measured once more on a fresh server and keeps
  the better reading whole, so one noisy reading cannot fail a release. When
  an earlier release's result cannot be read (GitHub down or rate-limited, a
  corrupt artifact) or the soak did not run the 600,000-page fixture, the arm
  fails with the cause named instead of silently skipping the regression
  check; the first release after this gate shipped, which has no earlier
  result at all, is checked on the fixed bars alone. The p95 bar
  is 3 s, not 2 s, because on good builds the slowest searches (four-word
  queries, whose title arm takes about 1.3 s) already sit near 2 s.
- **Slow machine or slow code.** When the 2 ms cell misses a bar, and nothing
  but speed failed, the gate checks out the last release that passed and
  measures it on the same machine and the same brain: old, new, new, old, about
  10 minutes per failing arm. The run passes, marked "slow machine", only when
  the old release misses the same bar in both of its readings and the new one is
  at most 15% slower: in nine of ten searches one by one (each at the better of
  its two times), at p50 and at p95. A p95 above 4,500 ms always fails. It
  also fails, as it did before this comparison existed, when the old release
  can't be installed, fails a search on this brain or gives only partial results,
  and when a migration lies between the two releases: the old one can still
  search the migrated brain, so a migration that slows every search would look
  like a slow machine. The report names both releases' numbers. A slow-machine run
  can promote its release, but never serves as the comparison for a later one,
  so small slowdowns can't add up unseen.

The 2 ms cell blocks: a failure turns the soak run red with a message naming
the arm, the numbers, the slowest timed part and the last release's numbers,
and the [daily stable check](#daily-stable-check) never promotes that release.
The 65 ms cell records the same numbers without failing. `search-gate.md` in
the cell's artifact and the run summary hold the table; `search-gate.json`
holds every reading.

**The regression check could not run** (the message says why): re-dispatch
the soak on the same tag once GitHub recovers, or, to release on the fixed bars
alone, re-dispatch it with `search_gate_override` set to the reason, as below.

**A failure you believe is noise** (the second reading failed too, and the
comparison on the same machine didn't put it down to the machine, so rare):
look at `search-gate-calls.jsonl` first. Then either re-dispatch the soak on
the same tag (`gh workflow run production-soak.yml --ref v<VERSION>`) and let a
clean run qualify the release, or, when the slowdown is known and accepted,
re-dispatch it with a reason: `gh workflow run production-soak.yml --ref
v<VERSION> -f search_gate_override="<issue link and why>"`. An overridden run
still measures and reports; the gate passes with the reason and the actor
recorded in `search-gate.json` and the scoreboard, and the run summary warns.
An overridden run never serves as the next release's baseline. To compare two
builds on one loaded brain, run the script again with `--repo <other
checkout>`.

Cost: `production-soak-schedule.yml` and `production-soak.yml`'s `plan` job
run on `ubuntu-latest`, and each soak cell runs on
`ubicloud-standard-16-ubuntu-2404` (16 vCPU, 64 GB RAM, required so warm search
on the 601k-page Postgres brain stays at 1.5–1.6 s p95 instead of 3.2–4.2 s on
`standard-8`), once a day for the newest unsoaked release plus immediately on
releases carrying an `important:` fragment or unpromoted `stable:important` PR
(about $6 per soak across both cells at $0.010 per cell-minute, down from ~$6 per
release x 4+ releases/day). The gate itself adds about 10 to 15 minutes per
cell.

### The `publish-template` job

After the release job, a `publish-template` job updates the rendered
agent-workspace template repo (the GitHub "Use this template" door,
`vars.TEMPLATE_REPO`, default `garrytan/gbrain-agent-template`) from CI only —
no human pushes it by hand, so what adopters clone is exactly what this repo
reviewed — using a conditional `--force-with-lease` push against the observed
`refs/heads/main` OID (must-be-absent only during verified bootstrap). It is
guarded four ways: the release above fully published; the vendored tree
`templates/bootstrap/template-repo/` exists (skip, never fail, if not); the
`TEMPLATE_REPO_PAT` secret is configured (skip if not); and `pointer-gate`
(`scripts/release-pointer-guard.ts`) confirms the release is at or above
`max(latest-stable, stable, $TEMPLATE_REPO:main)` (skipping older repairs and
failing closed on API, unreadable-version, or commit-subject/stamp mismatch
errors). Before pushing, it regenerates the template tree
(`bun run scripts/generate-template-repo.ts`) and byte-diffs it against the
vendored copy — a mismatch fails the job; regenerate + commit the vendored
tree (`scripts/check-bootstrap-templates.sh` runs the same diff offline in
`bun run verify`).

**`TEMPLATE_REPO_PAT` scope:** a fine-grained PAT with `contents: write` on
the template repository ONLY — no other repositories, no other permissions.
Configure it as a repo secret; when absent, template publishing is disabled
and the job skips cleanly.

Why every bump, not selective: the alpha update check reads `VERSION` at
`latest-stable`, and binary self-update downloads that exact release
(`src/core/binary-self-update.ts`). Any version without a release tells binary
installs an upgrade exists that self-update cannot apply.

Invariants:

- **Asset names are a contract.** The build matrix's `artifact:` names must
  equal what `expectedAssetName()` in `src/core/binary-self-update.ts`
  returns (`gbrain-darwin-arm64`, `gbrain-linux-x64` today). Each binary
  also ships as `<name>.tar.xz` (one entry, `gbrain`, byte-identical to the
  raw file) with its own build attestation; `scripts/install.sh` and binary
  self-update download the archive first and fall back to the raw file.
  Adding a platform means updating BOTH plus the version job's completeness
  check (which lists the archives too); `test/release-workflow.test.ts` pins
  all of it.
- **The Rust engine's programs.** `gbrain-engine-<platform>-<arch>.zst`, for Mac and
  Linux on arm64 and x64, are what `src/core/rust-next/program.ts` fetches for whoever chose that
  engine. The `engine` job builds each on its own platform (`scripts/release-engine-build.ts`, on
  Linux in an image with glibc 2.28), makes a brain with it, moves that over and back
  (`scripts/release-engine-smoke.ts`), and attests it. A release waits for all four. The Mac ones
  are signed ad hoc, which is enough for a file that gbrain fetches: macOS only asks about files
  that a browser marked. To offer them as a download in a browser, they would need an Apple Developer ID and notarization.
- **Idempotent + self-repairing.** The version job skips when a release for
  `v<VERSION>` already exists with all expected assets (a subset check: an
  extra asset does not make it incomplete); a partial release
  (tag but no release, or missing assets) is completed on re-run. Racing
  master pushes queue via the `release` concurrency group — a skipped
  intermediate version is fine, latest is what matters.
- **Repairs never rewind release pointers.** For releases on workflows carrying
  `scripts/release-pointer-guard.ts`, retrying an incomplete older release
  repairs its `v<VERSION>` assets but skips `latest-stable`,
  `template-repo:main` and `codex-plugin` when the release is older than
  `max(latest-stable, stable, destination-branch)`, and every moving-pointer
  push is gated with `--force-with-lease` against its observed raw ref OID
  (must-be-absent only for verified bootstrap). Older pre-guard releases must
  use an asset-only `gh release upload` instead of a workflow re-run.
- **Historical tags are never rewritten.** Old 3-segment versions keep their
  history; every new 4-segment `VERSION` mints a fresh tag.
- **Permissions stay scoped.** `contents: write` lives on the release job
  only; everything else runs read-only.
- **Never advance `latest-stable` on a partial release.** The tag moves only
  as the final release-job step, after every asset has published. Manual
  re-advances must point at a fully published `v<VERSION>` release.

## PR descriptions cover the whole branch

Pull request titles and bodies must describe **everything in the PR diff against the
base branch**, not just the most recent commit you made. When you open or update a
PR, walk the full commit range with `git log --oneline <base>..<head>` and write the
body to cover all of it. Group by feature area (schema, code, tests, docs) — not
chronologically by commit.

This matters because reviewers read the PR body to understand what's shipping. If
the body only covers your last commit, they miss everything else and can't review
properly. A 7-commit PR with a body that describes commit 7 is worse than no body
at all — it actively misleads.

When in doubt, run `gh pr view <N> --json commits --jq '[.commits[].messageHeadline]'`
to see what's actually in the PR before writing the body.

## Community PR wave process

Fix waves built from outside PR lists ended on 2026-11-01. Each outside PR is
now triaged promptly when it arrives, under the stewardship model in
[CONTRIBUTING.md](../CONTRIBUTING.md#how-an-outside-pull-request-is-handled):
responsiveness is open and the code supply chain is closed. External PRs are
read as text only and welcomed as high-signal repros, reference implementations,
and design proposals—never checked out, run, or directly merged into `master`.
After our checks, a small fix (at most 50 changed lines of ordinary GBrain
source, plus the test) may be used as written: we copy the reviewed lines onto
our own branch, name the author (`Contributed by @handle`, `Co-Authored-By:`,
`CHANGELOG.md`), and run our own tests. Larger changes—and any change touching
sign-in and access, release and CI, dependencies, build and package settings,
install and update code, scripts, files that instruct agents, generated or
binary files, or anything that starts a program, contacts a network, reads keys,
or decodes hidden text—are still rebuilt from scratch on current `master`
through the full test, evaluation, and security checks with full contributor
attribution. Either way, the internal PR lists the outside PR on a
`Supersedes #N` line so the [closeout](#fix-wave-closeout) closes it cleanly
(closed, not merged) with a link to the verified commit (reporting `master`
merge separately from prerelease, verified release attestation, and `stable`
promotion). No outside branch is merged directly. The steps below document the
older batch procedure; steps 4 to 7 still apply to any internal PR landing
outside work.

1. **Categorize** — group PRs by theme (bug fixes, features, infra, docs)
2. **Deduplicate** — if two PRs fix the same thing, pick the cleanest design
   for our branch, credit every contributor whose report or reference PR
   informed the fix (`Contributed by @handle`, `Co-Authored-By:`, and
   `Supersedes #N`), and close each outside PR cleanly with a link to the
   verified fix.
3. **Internal branch** — create a branch from current `master` and read the
   external diff as text only. For a small non-sensitive fix (at most 50 changed
   lines of ordinary GBrain source, plus the test), you may copy the reviewed
   lines onto our own branch and write/run our own tests; rebuild larger or
   sensitive changes from scratch with independent tests. Never check out, run,
   or merge external branches directly.
4. **Test the rebuild** — verify with `bun test && bun run test:e2e` (full E2E lifecycle).
   Every fix must have test coverage. Run
   `bun run audit:contributors <base>..<rebuild-head>` over the internal rebuild branch's
   own, already-read commits to re-prove, per change, that its tests fail with its
   product hunks reversed. Never pass `--prs` with open outside PR heads: it trial-merges
   those heads and runs their tests, and outside code is never run. Its Markdown table
   keeps mechanical results apart from your verdicts
   (see [Contributor audit](TESTING.md#contributor-audit)). Paste the table into the
   PR body.
5. **Security review** — run `bun run wave-security-scan <base>..<rebuild-head>` over the
   internal rebuild branch (the repeatable mechanical sweep). It ALARMS on newly-introduced
   obfuscation/eval in code, secrets found by gitleaks **with the test/skills allowlist
   stripped**, and any committed `admin/dist` change (the bundle-backdoor artifact); new
   outbound endpoints, spawns, env reads, and dependency changes print as context. Exit 1
   means "eyeball before shipping," not "unsafe" — read the ALARM rows and the context lists,
   and confirm each is benign. Link the result (or a one-line "clean") in the wave PR body.
   This is the standard's teeth: a wave PR body that claims "security reviewed" must have run
   this. It is a net, not a proof — a human still reads the diffs.
6. **Close with context** — every closed PR gets a comment explaining why and what (if
   anything) supersedes it. Contributors did real work; respect that with clear communication
   and thank them. In the wave PR body, put each folded-in contributor PR on a
   `Supersedes #N` line and each fixed issue on a `Fixes #N` line: when the wave merges,
   the [fix-wave closeout](#fix-wave-closeout) closes those PRs with a thank-you comment and
   GitHub closes the issues. Write `Addresses #N` or `Refs #N` for anything only partly
   done, so it stays open. Close declined or duplicate PRs by hand, with the reason.
7. **Ship as one PR** — single PR to master with all attributions preserved via
   `Co-Authored-By:` trailers. Include a summary of what merged and what closed.

**Community PR guardrails:**
- Always AskUserQuestion before accepting commits that touch voice, tone, or
  promotional material (README intro, CHANGELOG voice, skill templates).
- Never auto-merge PRs that remove YC references or "neutralize" the founder perspective.
- Preserve contributor attribution in commit messages.

### Fix-wave gate

`.github/workflows/fix-wave-gate.yml` (job `contributor-gate`) fails every PR
unless its head repository is `garrytan/gbrain` with a matching positive
integer repository id to the `garrytan/gbrain` base repository and
`head.repo.fork !== true`. Only maintainers can push to `garrytan/gbrain`, so
GBRA thread PRs (`capy/*`) and `garrytan/*` branches pass; fork PRs fail whatever
their branch, labels, or author. When a contributor PR opens, a second job posts
one comment with the same text as the failure: how outside contributions are
handled (responsiveness is open while the code supply chain is closed; outside
PRs are welcomed as high-signal bug reports, repros, and reference
implementations; after our checks, a small fix of at most 50 changed lines of
ordinary GBrain source plus the test may be copied onto our own branch with
author credit and our own tests, while larger or sensitive changes are rebuilt
on `master`; either way the PR is closed, not merged, with full attribution
via `Contributed by @handle`, `Co-Authored-By:`, and `CHANGELOG.md` and a
link to the verified commit, keeping `master` merge, prerelease, verified
release attestation, and `stable` promotion distinct), what proof speeds up triage, the
limit of 20 open pull requests (drafts included), and links to `CONTRIBUTING.md#welcome-prs` and
`CONTRIBUTING.md#how-an-outside-pull-request-is-handled`.

The workflow uses `pull_request_target`, so the workflow and
`scripts/fix-wave-gate.ts` always come from the default branch: a PR that edits
either cannot change its own result. It reads only the event payload (and PR
comments in the comment job), never PR code, with `permissions: {}` at the top,
`pull-requests: read` for the gate and `pull-requests: write` only for the
comment job. Missing, null, empty, or ambiguous head/base repository metadata
(such as a deleted fork, missing repository id, spoofed name, or `fork: true`)
fails closed. The check runs on `opened`, `reopened` and `synchronize`; a title or
description edit or a new base branch starts nothing
([CI event parity](ci-event-parity.md#description-edits)). It runs for every base
branch, so an outside PR opened against another branch has already failed when it
moves to `master`.

**No label or override bypass.** No label, human allowlist override, docs/typo
exception, trusted-outside-author exception, or bot/agent exception can clear
`contributor-gate` for an outside PR. Accepted outside contributions always land
on a `garrytan/gbrain` branch—by copying reviewed lines for small non-sensitive
fixes or rebuilding larger and sensitive changes—never by merging an outside
fork directly.

**Turning it on (repository settings, maintainer only).** The guard is active only
after this step; until then the check is advisory. Settings → Rules → Rulesets (or
Settings → Branches → the `master` protection rule) → Require status checks to pass →
add `contributor-gate` with GitHub Actions as the source → save. The check must have
run once on any PR before GitHub offers it in the picker.

**Residual risk.** A same-repo branch (`capy/*` or `garrytan/*`) passes the
technical head-repo check by design; branch location or author alone does not
prove origin. Maintainers verify origin and scope during internal review
(independent rebuild, or reviewed small-fix reuse on ordinary source) and hold
any PR whose origin is unclear.

### Fix-wave closeout

`.github/workflows/fix-wave-closeout.yml` (job `close-superseded`) runs when a PR
into master closes. If it merged and its head repository is `garrytan/gbrain`,
`scripts/fix-wave-closeout.ts` reads the merged PR's body and closes every open pull
request named on a `Supersedes #N` line (`Supersedes #5085`, `- Supersedes #5089,
#5096 and #5107`, `**Supersedes:** #5113`). Only the list right after the keyword
counts, so `Supersedes #5140, which conflicts with #5000` closes #5140 alone. Each
closed PR gets one comment, keyed by `<!-- fix-wave-closeout -->`, that thanks the
contributor, links the wave, and says the work landed with credit when the wave body
contains `Contributed by @<their handle>`. Numbers that are issues or already-closed
PRs are skipped. A failed close is a warning in the run log, and the step summary
lists every number with what happened to it. One run closes at most 50 PRs.

Issues need nothing extra: `Fixes #N` in the same body closes them through GitHub.
Before this workflow, contributor PRs stayed open after their wave merged, which is
most of why the open-PR count grew. To preview a body locally without writing
anything, save the event payload and run
`bun scripts/fix-wave-closeout.ts --event <payload.json> --dry-run`.

Because it acts only on merged same-repo PRs, it runs on `pull_request` (`closed`)
rather than `pull_request_target`, explicitly sparse-checks-out only the script
from `ref: master`, and never checks out or runs PR code. Permissions are `{}` at
the top and `contents: read` plus `pull-requests: write` for the one job.

## Checking out PRs from garrytan-agents

`garrytan-agents` is the AI-authored PR account and is NOT a collaborator on
this repo. Its PRs live in a fork, so GitHub Actions triggered by
`pull_request` events on those PRs do not receive base-repo secrets. Any CI
job that needs `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or similar will fail
with empty-env auth errors, regardless of what's set on the base repo. This
is a GitHub security default, not a config bug.

This procedure applies **only** to owner-controlled `garrytan-agents` branches
after full diff audit. **Never** check out, run, or push an outside
contributor's fork branch to `origin` (doing so would bypass `contributor-gate`
and expose base-repo CI secrets to untrusted code); read outside diffs as text
only and land accepted fixes on a fresh branch from `master` (copying reviewed
lines only for small non-sensitive fixes, and rebuilding larger or sensitive
changes).

When the user says "check out <PR link>" and the PR is from `garrytan-agents`,
move that owner-controlled branch into the base repo before running CI:

1. `gh pr checkout <N>` — pull down the fork's branch. Note the PR number and
   head branch name (`gh pr view <N> --json headRefName --jq .headRefName`).
2. `git push origin HEAD:<branch-name>` — push the same branch to the base
   repo (origin points at `garrytan/gbrain`, not the fork). This is the move
   that gives CI access to secrets.
3. `gh pr close <N> --comment "moving to base-repo branch for secret access"`
   — close the fork PR so the queue stays clean.
4. `gh pr create --base master --head <branch-name>` — open the replacement
   PR from the base-repo branch. **Preserve the original PR's title and body
   verbatim** (`gh pr view <N> --json title,body`); contributor attribution
   moves to a `Co-Authored-By:` trailer if needed.

Why this over alternatives: adding `garrytan-agents` as a collaborator, or
flipping the repo-wide "send secrets to fork PRs" toggle, both broaden
secret distribution to every fork PR from that account or any fork. Moving
the branch keeps secret scope tight to just the one PR being shipped.

## OpenClaw plugin on ClawHub

[`packages/openclaw-plugin`](../packages/openclaw-plugin/README.md) is the
plugin OpenClaw users install from ClawHub as `@gbrain/gbrain`.
`.github/workflows/publish-openclaw.yml` publishes it for each version that
becomes Stable. The plugin installs the stable GBrain, so no other version goes there.

- **When.** Each time a daily stable check or a promotion by hand ends, it looks
  whether ClawHub lacks the current Stable. If so, it starts a second run on that
  version's `v<version>` tag, which packs the plugin from that commit, looks
  again, and hands the archive to ClawHub. Its last job waits up to 30 minutes
  for ClawHub's scan, so if `confirm` is green, the version is public. A run with
  nothing to publish is green too, with `confirm` skipped; its `pack` job says
  why. A release that has no `publish-openclaw.yml` of its own is skipped.
- **What it never publishes.** A version that isn't Stable, a rollback, or a
  version older than ClawHub's latest. A version that is there already from the
  same commit is left alone. From another commit, or when ClawHub can't be read,
  the run fails. After a rollback ClawHub keeps the newer plugin, which installs
  the older Stable; withdraw it on ClawHub if the plugin itself is the problem.
- **Stable never waits.** It starts only after the promotion has ended, so
  a failure can't stop, delay or undo one.
- **Try again.** The next stable check does it by itself. At once:
  `gh workflow run publish-openclaw.yml --ref v<version> -f dry_run=false`.
  GitHub's "Re-run failed jobs" publishes nothing, because it skips the second look.
- **Stop it.** Set the repository variable `OPENCLAW_AUTO_PUBLISH=off`. Taking away
  the connection on ClawHub stops it from that side too.
- **Try it without publishing.** `gh workflow run publish-openclaw.yml --ref <branch or tag>`
  packs that ref and runs ClawHub's checks on it (`dry_run` is on by default).
- **Sign-in.** No key is stored. ClawHub is connected to `garrytan/gbrain` and
  `publish-openclaw.yml`, without an environment, and checks GitHub's short-lived
  token for that run. Only the job with ClawHub's own reusable workflow can ask for
  one. That workflow is pinned to a full commit: read it again before you move the pin.
  A ClawHub organization admin makes or removes the connection
  (`clawhub package trusted-publisher set|delete @gbrain/gbrain`).

By hand, from a clean checkout of the stable release's tag:

```bash
bun install --frozen-lockfile --ignore-scripts
bun scripts/pack-openclaw-plugin.ts /tmp/gbrain-plugin   # writes /tmp/gbrain-plugin/package and a .tgz; publishes nothing
clawhub package validate /tmp/gbrain-plugin/package
clawhub package publish <that .tgz>                      # only with the owner's go; validate leaves reports in the folder
```

ClawHub takes three-part versions, so GBrain `A.B.C.D` is published as
`A.B.(1000*C+D)`: 0.60.885.2 becomes 0.60.885002.

`gbrain upgrade` never runs `clawhub update gbrain` (#8464): that command updates
a ClawHub *skill* named gbrain from any publisher, and we publish none, so it
would install someone else's package.

## Plugin dist tree (codex/claude lanes)

The committed `plugin/` and `plugin-variants/` trees embed the VERSION stamp
(the variants' generated plugin manifests carry it too), so a release bump
drifts them. After bumping VERSION/package.json, run `bun run
scripts/generate-plugin-tree.ts --out plugin --variants-out plugin-variants`
and stage `plugin/` + `plugin-variants/` + `skills/plugin-lanes.json`.
`scripts/check-plugin-tree.sh` (in `bun run verify`) and the release
`publish-codex-plugin` job both fail on drift.

When personas change in `skills/plugin-lanes.json#personas`, also hand-edit
`.claude-plugin/marketplace.json`: the variant entries must match the
personas block exactly (`test/codex-plugin-manifest.test.ts` pins the
mapping, so a persona added without a marketplace entry fails the suite).
