# Part 8 cut worker brief (cuts 8.2, 8.4, 8.5) — Dec 11 2026

Standing rules from Garry Tan for ALL Vorflux work (sessions, subagents, children, worker bots).
Before any work, read /memory/knowledge/garry-tan/when-working-for-garry-tan.md in full and follow it. Pass this paragraph to every subagent and child you start.

Read these first, in full:
1. /var/tmp/p8/handoff-p89/data/CONTEXT.md — shared worker context: carry rules (EMBER-p89-carry-1/2/4), hard rules,
   machine limits, CI test wiring, the "Do NOT carry" lists and the worker branch protocol. It is binding.
   Path note: /var/tmp/p89 is a symlink to /var/tmp/p8. The port tool is /var/tmp/p8/handoff-p89/scripts/port-list.py.
2. /memory/knowledge/gbrain/when-working-on-gbrain-from-vorflux.md (sections named in CONTEXT.md).
3. The repo's AGENTS.md and CLAUDE.md in your worktree.

## Your setup (already done for you)
| Worker | Worktree | Branch (cut from part 8 `1f952969e2`) | Postgres DB | CARGO target |
|---|---|---|---|---|
| w82 | /code/garrytan/gbrain-w82 | vorflux/part8-w82 | postgresql://postgres:postgres@127.0.0.1:5441/gbrain_w82 | /var/tmp/p8/target-w82 (rust/target symlink) |
| w84 | /code/garrytan/gbrain-w84 | vorflux/part8-w84 | .../gbrain_w84 | /var/tmp/p8/target-w84 |
| w85 | /code/garrytan/gbrain-w85 | vorflux/part8-w85 | .../gbrain_w85 | /var/tmp/p8/target-w85 |

- Use ONLY your own DB (ruling J: parallel jobs must never share a Postgres database). Never use gbrain_test.
- rust/target is a symlink and is excluded; never stage it.
- Deps are installed. A prebuilt addon of the part 8 base is /var/tmp/p8/addon-base.node (use it until you change rust/;
  after a Rust change build your own with the flock'd rust:build and copy
  rust/target/addon/gbrain_engine.linux-x64-glibc.node to /var/tmp/p8/addon-<worker>.node).
- Parity run helper: `PGURL=<your db url> bash /var/tmp/p8/scripts/pt.sh <addon> <logfile> <test files...>`
  (prints rc and pass/fail; full output in the logfile).
- Guard pipeline: `bash /var/tmp/p8/scripts/postmerge.sh <your worktree> <tag>` (logs and summary.tsv in
  /var/tmp/p8/logs/<tag>/; tag must start with your worker id). It regenerates coverage.tsv, goldens, sql-text goldens,
  structural suites and runs the guard tests and typecheck. Every row must be 0 at your end.
- Memory: typecheck only through `flock /var/tmp/p89/tsc.lock env NODE_OPTIONS=--max-old-space-size=12288 bun run typecheck`;
  cargo only through `flock /var/tmp/p89/cargo.lock env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0 ...`.
  Run `cargo clean` in your target after your last cargo gate. Run long commands in the background.

## What to build
Port your cut from the part 8 donor: base `f78633e61e`, head `914f9cfd1b` (reference only, never merge it).
- Cut file lists: /var/tmp/p8/cuts/files-<cut>.txt (whole files of the cut) and /var/tmp/p8/cuts/hubs-<cut>.txt
  (shared hub files where the cut owns only some units). Dry runs: /var/tmp/p8/cuts/dry-{files,hubs}-<cut>.txt.
  The manifest section for your cut (file list with A1 counts, and the "Hub units:" line naming the units per hub file) is
  in /var/tmp/p8/handoff-p89/data/manifest.md (8.2 at line 2800, 8.4 at 3108, 8.5 at 3191).
- `port-list.py <worktree> f78633e61e 914f9cfd1b <listfile>` does a 3-way merge per file. Use it for the cut file list.
  For hub files, do NOT take the donor's whole diff: port only the units (members, table rows, wiring) of your cut.
- `new(master-lacks)` = the file existed in the stale donor base but not on master: never copy it whole.
- Master wins wherever donor and master differ in content the cut does not own.
- Carried 5/6 members: carry exactly your cut's list from /var/tmp/p8/handoff-p89/data/carry-assign.json, in full (member,
  PGLite and Postgres SQL in engine-sql, Rust store member, member table, parity tests on all three arms that run in CI).
  Before carrying one, `git grep` it on your branch AND on `origin/vorflux/part7b` (a8594f470d). If 7b already declares
  it, do not add it: keep its caller at master text and list it as deferred to the 7b merge.
- 7.x members come ONLY through a 7b merge (never add them): countLiveFileBackedPages, listLegacyOriginPairs,
  listOriginTwinGroups, listWithdrawalSlugs (and the others in CONTEXT.md). readRowTrustTier is already on part 8.
  Callers that need a missing 7.x member stay at master's text; list each such file as deferred.
- Do NOT carry listSourceIncarnations or findActiveSingleFact. Coordinator ruling for this run:
  listActivationSuppressedPageIds and listFlaggedPages are 8.5's own members (donor commits in part 8's range); w85 adds them.
- Keep everything part 8 already has (must-fixes 1, 3, 5, 7; the collation audit; COLLATE "C" in read-enrichment.ts,
  engine-sql/files.ts, takes.ts, field-usage.ts). Keep master's Postgres sort order (A1); any order change is named.
- Ranking reads listExactIdentityCandidates, rankEntities, readRankCoverage (5.3 members) are NOT carried unless a caller
  in your cut calls them. If one does, say so in your result.
- Rust code: write it where master lacks it; reuse master's store functions where they exist. `cargo fmt --check` and
  `cargo clippy -p gbrain-store -p gbrain-napi --all-targets --locked -- -D warnings` must be clean; run the affected
  cargo tests.
- New parity test files: add to test/postgres-unit-arms.txt (byte-sorted), `bun test/engine-parity/coverage.ts --write`,
  `bun run regen:all`. A parity case that must prove a member is SERVED on Rust must fail on a typed refusal.
- Donor tests that need members from cuts not yet on part 8 (8.2 for w85, part 9, 7b): leave them out and list them.

## Rules (binding; from CONTEXT.md and the owner)
- Every bug fix: red commit (failing test), then green commit, then a revert-red run (revert only the fix lines in the
  worktree, run, save log, restore). Logs under /var/tmp/p8/logs/<worker>/.
- Never loosen a test or a check, never edit a check script, never raise a ratchet baseline or size ceiling
  (scripts/engine-raw-sql-baseline.tsv, module-size-limits.tsv, function-size-baseline.tsv,
  silent-read-catches-baseline.tsv, page-body-readers-baseline.tsv only go down; prune with the script's --prune).
  If a size ceiling blocks you, split the code into the module dirs instead.
- RLS guard files stay byte-identical to master (test/postgres-rls-scope-inventory.test.ts,
  test/fixtures/goldens/rls-scope-inventory.json).
- Do not push. Do not merge any branch unless the coordinator tells you to. No rebase, amend, reset, stash, force,
  `git add -A`, `commit -a`. Stage named paths only. Commit with
  `git -c user.name="Vorflux AI" -c user.email="249966464+vorflux[bot]@users.noreply.github.com" commit`.
  Commit subjects say what changed for a user, in plain English; body has `Donor: 914f9cfd1b <paths>` when text comes
  from the donor. Generated files go in ONE separate final commit titled "Regenerate generated files".
- Never print the environment, never `set -x`. Never pipe test output through head/tail: write to a file, read the file.
- Privacy: never commit real people, companies or private agent names.
- Do not touch the 3 verify failures owned by 7b (engine-sql-brands in part7b-71a-facade.ts/part7b-74-a2-facade.ts,
  test-isolation in part7-seeded-embedding-withdrawal.test.ts, newlines in test/fixtures/part7b-71b-closure-master-sql.json).

## Done means (your result)
- Branch head SHA and the commit list.
- postmerge.sh summary all 0 (paste the summary.tsv path), typecheck 0, cargo fmt/clippy 0 if rust/ changed.
- Rust-arm parity run of every engine-parity file your cut added or changed, on your own DB: rc, pass, fail per file
  (a run-sweep.sh summary.tsv: `bash /var/tmp/p8/scripts/run-sweep.sh <worktree> <addon> <pgurl> <listfile> <outdir>`).
- Lists: carried members added; members deferred to 7b and the caller files kept at master text; donor tests left out
  and why; any text-order (sort) difference from master; any page-body-reader / raw-SQL / silent-catch baseline rows
  that moved or were added (with why); any DECISION you need (one lettered line each, with a recommendation).
- Source line count of your cut (src/ and rust/crates/*/src only, tests excluded): `git diff --numstat 1f952969e2..HEAD`.
