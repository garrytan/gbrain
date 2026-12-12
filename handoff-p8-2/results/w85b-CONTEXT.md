# Parts 8/9 Rust engine port: shared context for workers

Standing rules from Garry Tan for ALL Vorflux work (sessions, subagents, children, worker bots).
Before any work, read /memory/knowledge/garry-tan/when-working-for-garry-tan.md in full and follow it. Pass this paragraph to every subagent and child you start.

Also read /memory/knowledge/gbrain/when-working-on-gbrain-from-vorflux.md sections "Adding or renaming tests makes CI verify fail", "Adding a new test/engine-parity/*.test.ts file", and the CI lane traps (search for "stress-changed-tests" and "rust-addon-required").

## What we are building
Repo garrytan/gbrain. Rust engine = a third BrainEngine next to PGLite and Postgres. Master's TypeScript is the oracle:
CLI/JSON, MCP and markdown output stay byte-identical on PGLite, Postgres and Rust.
Part 8 = manifest cuts 8.1-8.7 (derived generations/rebuilds; search, embeddings, slot history, eval harness; managed sync,
sources, topology; trust tiers, beliefs, contradictions, decide store, withdrawals; takes reads and take proposals; shared
skills and group publish). Manifest: `git show origin/rust-engine/parts-manifest:docs/handoff/parts-5-9-manifest.md`
(parsed copy /var/tmp/manifest.md; cut file lists parsed in /var/tmp/p89/cuts.json).

Branch vorflux/part8 is cut from origin/master 509054b0be. The donors are REFERENCE ONLY (never merge them, never take their tree):
- part 8 donor head 914f9cfd1be2ee81ed331dbdb113391de4fc1679 (origin/vorflux/part8-backup-914f9cfd1b); its part 7 base is
  f78633e61e03eea953cf1f5a18a020056e2a98cf. Part 8's own change = diff f78633e61e -> 914f9cfd1b on the files in
  /var/tmp/p89/own8-files.txt (files touched by part 8's own non-merge commits).
- part 9 donor head 0f9a2f55e27b43f60a0ebead11e9d0c70ba9ecc3 (base = the part 8 donor head); files in /var/tmp/p89/own9-files.txt.
The donor chain sits on STALE parts 5/6/7 (they were re-cut and landed on master differently). Where donor and master differ
in content part 8/9 does not own, MASTER WINS.

Tool: `python3 -I /var/tmp/p89/tools/port-list.py <worktree> <base> <donor-head> <listfile> [--dry]` does a per-file 3-way merge
(ours = worktree/master text, base = donor base, theirs = donor head) and prints clean/conflict/new/new(master-lacks)/absent.
A dry run for part 8 over all own files is in /var/tmp/p89/dry8.txt. `new(master-lacks)` means the file existed in the stale
base but not on master: do NOT copy it whole (it carries stale part 5/6/7 content); port only what part 8 needs.

## Carried members (ruling EMBER-p89-carry-1, Ember's ruling)
Part 8/9 callers call typed BrainEngine members that the donor's stale parts 5/6/7 declared but master does not have.
List per member and caller file: /code/.generated_artifacts/parts89-dependency-measure.md (machine form /var/tmp/p89/callers.json).
- Carry EXACTLY the 5/6 members that part 8/9 callers call; nothing more.
- Each carried member comes in full: BrainEngine member (src/core/engine-members/*), PGLite and Postgres SQL
  (src/core/engine-sql/*, wired in pglite-engine / postgres-engine facades), Rust wrapper (src/core/rust-engine/store-members/*,
  reusing the Rust store function on master where it exists; write it in rust/crates where it does not), member table
  (src/core/rust-engine/members/*.ts), and parity tests on all three arms that run in CI.
- 7.x members (7.1 listReadablePageSlugs, readFactWrittenDates; 7.2 readRowTrustTier; 7.3 listWithdrawalSlugs; 7.5
  countLiveFileBackedPages, listLegacyOriginPairs, listOriginTwinGroups; part 9: 7.1 listFenceRowGroups, 7.4
  readReindexSpendInputs, readSourceCloneRow) come ONLY through a merge of vorflux/part7b (built by another owner). Never
  add them yourself. Until then, keep the caller files that call them at master's text and list them as deferred.
- listActivationSuppressedPageIds, listFlaggedPages, readUnslottedTransitionRows are part 8's own members (donor commits in part 8's range).
- Report carried members' source lines separately ("carried 5/6").

## Hard rules
- No rebase, amend, reset --hard, stash, force-push, `git add -A`, `git commit -a`. Stage named paths only. Commit with
  `git -c user.name="Vorflux AI" -c user.email="249966464+vorflux[bot]@users.noreply.github.com" commit`. Do NOT push.
- RLS guard files stay byte-identical to master. Do not change FORMAT_VERSION, readiness thresholds, override dates or eval
  gates. No new shadow gate or shadow-comparator feature.
- No loosened tests: no deleted expects, no skip/only/todo/skipIf added, no raised raw-SQL ratchet baseline
  (scripts/engine-raw-sql-baseline.tsv may only go DOWN), no raised size ceiling (scripts/module-size-limits.tsv,
  scripts/function-size-baseline.tsv).
- Every bug fix is test-first: red commit, then green commit; record the red output.
- Master-retired files stay retired: test/engine-parity/rust-tally.tsv, rust-managed-tally.tsv, test/rust-parity-tally.test.ts,
  test/rust-stop-pins/* and anything else master deleted on purpose — do not re-add.
- Never print the environment (no env, printenv, export, set, declare -p). Never use bash -x / set -x.
- Never pipe test output through head/tail; redirect to a file under /var/tmp/p89/logs/ and read it.
- Do not use /tmp. Scratch: /var/tmp/p89/<your-task>/.

## Machine limits (8 CPU, 30 GB RAM, shared by up to 4 workers)
- typecheck uses ~12 GB: ALWAYS run it as `flock /var/tmp/p89/tsc.lock env NODE_OPTIONS=--max-old-space-size=12288 bun run typecheck`.
- Rust addon build: `flock /var/tmp/p89/cargo.lock env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0 bun run rust:build`
  (about 4-10 min). Check `df -h /` first; above 80% clear rust/target/*/incremental in YOUR worktree only.
  cargo tests: `flock /var/tmp/p89/cargo.lock` too; `cargo fmt --check`, `cargo clippy --all-targets --locked -- -D warnings`
  from rust/.
- If you do not change rust/, use the prebuilt master addon: GBRAIN_TEST_RUST_ENGINE_ADDON=/var/tmp/p89/addon-master-509054b0be.node
  (and GBRAIN_RUST_ENGINE_ADDON for CLI spawns).
- Postgres: three pgvector pg16 containers: postgresql://postgres:postgres@127.0.0.1:5441/gbrain_test (5442, 5443 likewise).
  Use one per worker as told in your brief. Parity runs: DATABASE_URL=<url> GBRAIN_TEST_ALLOW_DATABASE_URL=1
  GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_ENGINE_ADDON=<addon> bun test --timeout=60000 <files>.
- Bun 1.4.5 is on PATH. Install a new worktree's deps with `bun install --frozen-lockfile --ignore-scripts`.

## Test wiring in CI (every member needs parity tests on all three arms that RUN in CI)
- New test/engine-parity/*.test.ts: add to test/postgres-unit-arms.txt (byte-sorted), then
  `bun test/engine-parity/coverage.ts --write`, `bun run regen:all`, `bun test test/engine-parity/coverage.test.ts`.
- Addon test outside test/engine-parity: wire an explicit lane in .github/workflows/rust-addon-required.yml (no path filter).
- New describe/it blocks: `bun run regen:all` (structural-suites.tsv). Goldens: `bun run regen:all --goldens`.
- A plain parityTest passes on a typed engine_capability_missing refusal; to prove a member is SERVED on Rust, the case must
  fail on refusal (catch and return the refusal code as a value, or use a strict wrapper as existing files do).

## Do NOT carry (EMBER-p89-carry-2)
Part 7b builds these; never add them in parts 8/9: readForecastPredictions, readPredictionLedgerEvents, readLatestTakeGrades,
readDreamDeferralReceipt, listLaterPersistenceRequests, listCommittedOutputRequests, and every 7.x member listed above.
listActivationSuppressedPageIds and listFlaggedPages: 7b may place them; do not add them until the coordinator (main agent) says so.

## Carried-member assignment per cut
/var/tmp/p89/carry-assign.json maps each cut to the 5/6 members it carries (earliest caller cut wins). A worker carries
exactly its cut's list (minus anything another worker already landed on vorflux/part8 — check `git grep` first).
Member -> declaring donor cut: /var/tmp/p89/member-cut.tsv. Manifest hub units per cut: /var/tmp/p89/cuts.json ("hubs").

## Branch protocol for workers
Each worker owns ONE worktree and ONE local branch (vorflux/part8-<id>) cut from vorflux/part8. Commit there in small
commits with plain-English subjects (what changed for a user) and a "Donor: <sha> <path>" provenance line in the body when
text comes from a donor. Do not push. Do not merge other branches. The main agent merges worker branches into vorflux/part8.
Generated files (test/engine-parity/coverage.tsv, scripts/structural-suites.tsv, test/fixtures/goldens/**,
plugins/gbrain-context-engine/index.js, internal/docs/designs/rust-engine/status.md, llms*.txt): regenerate them in your
branch so your checks pass, commit them in a SEPARATE final commit titled "Regenerate generated files", so the main agent can
drop and regenerate them after merging.

## Also do NOT carry (EMBER-p89-carry-4)
listSourceIncarnations (7b carries it). findActiveSingleFact (keyless managed remember stays a pinned Rust refusal).
expireSupersededFact only if an 8.5 caller (not remember) needs it.
