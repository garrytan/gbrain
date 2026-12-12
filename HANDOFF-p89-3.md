# Parts 8 and 9 handoff 3 (Rust engine), Dec 12 2026

TL;DR: part 8 is pushed at `277a485413`. It holds the 7b checkpoint merge (`75377e32cb`, which carries
master `28174606db`) and must-fixes 1, 3 and 5, each test-first with red, green and revert-red evidence.
All guards are 0 except `verify`, which fails on 3 checks in files that are byte-identical to the 7b head.
We learned that most "red" runs fail first on the PGLite arm's `declaredButNotCalled` check; a revert of only
the gate line gives a Rust-specific red. You should do must-fix 7 (doctor callers) next, then 8.2/8.4/8.5.

Ruling for this work: EMBER-p89-successor-2 (rulings A-F). The full brief is the first message of the
predecessor session; the binding rules are repeated in "Rules" below. This owner handed off after 2
compactions (Ruling E).

## Branches and heads (checked with ls-remote at 03:50Z Dec 12)

| Branch | Head | State |
|---|---|---|
| `vorflux/part8` | `277a485413` | pushed fast-forward from `d07de71a46` |
| `vorflux/part89-handoff-3` | part 8 `277a485413` + this file + `handoff-p89-3/` | this branch; do not merge into part 8 |
| `vorflux/part9-handoff` | `36fedde229` | unchanged (if it moves, STOP and report BLOCKED) |
| `vorflux/part7b` | `994ae39789` | moved past the checkpoint `75377e32cb`; do NOT merge without Ember's signal (Ruling A) |
| `master` | `b1ec662196` | moved past `28174606db`; merge once more before READY only |
| `vorflux/part9` | not created | child of part 8 + plain merge of part9-handoff |

Commits on part 8 by this owner (all plain, no amend):
- `2c6694a951` Merge 7b `75377e32cb` (checkpoint). Generated files: ours + postmerge regen. rule409 test keeps
  `PART8_*` and takes `PART7B_CARRIED_ALLOWED`. postgres-unit-arms.txt: union, byte-sorted. Two
  page-body-readers rows moved (name in READY):
  - `cycle/extract-facts.ts expireDeletedPageFacts` -> `part7b-71b.ts readDeletedPageBody sql INLINE`
  - `facts/reconcile-watermark.ts readFactsReconcileBacklog` -> `part7b-71b.ts listFactsReconcileBacklog sql STREAM`
- `3c93c83398` must-fix 5 (readLegacyClaimFingerprints served on Rust).
- `3487f1d9b2` must-fix 3 (fence callers parity test).
- `277a485413` must-fix 1 (slotWindows on Rust; siblings.ts typed).

## Checks

- Gates at `2c6694a951` (`evidence/gates-2c6694.tsv`): all 0 except verify 1. `evidence/verify-2c6694-excerpt.txt`
  names 3 failing checks, all in files identical to the 7b head (7b-owned, Ruling B; no local fix):
  - `check:engine-sql-brands`: `part7b-71a-facade.ts:17`, `part7b-74-a2-facade.ts:24` double casts.
  - `check:test-isolation`: `test/engine-parity/part7-seeded-embedding-withdrawal.test.ts` lines 292-293
    mutate `process.env.GBRAIN_MAX_CHUNK_TOKENS` (R1).
  - `check:newlines`: `test/fixtures/part7b-71b-closure-master-sql.json` has no trailing newline.
- Cargo at `3487f1d9b2`: `cargo fmt --check` 0; clippy `-p gbrain-store -p gbrain-napi --all-targets --locked
  -D warnings` 0. Must-fix 1 changed no Rust code.
- Rust-arm sweep at `3487f1d9b2` (58 files, addon-mf): 57 files rc 0; 444 pass, 2 fail, both in
  `take-proposals.test.ts` from a Postgres `deadlock detected` on `page_write_guards` during test reset while
  another job used the same database. A solo rerun passed 11/0 (`evidence/take-proposals-*.txt`). Flake, not
  a code change; run sweeps alone on the database.
- Must-fix 1 tree: postmerge pipeline all 0 after `check-silent-read-catches --prune` (5 rows fell:
  siblings.ts factEntitySlugs, readIdentitySiblings, siblingCanonical, unclaimedBasename x2);
  `evidence/postmerge-mf1.tsv` shows silent 1 from before the prune. Related Rust-arm sweep 16 files, 199 pass,
  0 fail (`evidence/sweep-mf1-summary.tsv`). PGLite neighbors (facts-slot-history-gbra574, memory-sibling-facts,
  mentions-identity-siblings, tx-sibling-savepoint-rollback) rc 0.
- `check-master-preserved --no-fetch` 0 before both pushes (local origin/master was `28174606db`).

## Must-fix 1 DONE (`277a485413`)

- `src/core/search/slot-history.ts`: removed `if (lacksRawSql(engine)) return new Map();` and its import.
- `src/core/mentions/siblings.ts`: donor conversion (`evidence/siblings-donor.diff`) onto
  `readIdentitySiblingCandidates`, `readSiblingGroupRows`, `getPage`, `findExactSlug`, with ONE change from the
  donor: factEntitySlugs reads the page title with `getPage(slug, { sourceId })` (no private filter), as master's
  raw SELECT did. The donor's `excludePrivate` title filter would change master behavior. siblingCanonical now
  rethrows a typed capability refusal (donor behavior; a refusal is not "no group").
- Named difference: `readIdentitySiblingCandidates` orders by `slug COLLATE "C"`; master ordered by `slug`
  (database collation) under `LIMIT SIBLING_GROUP_CAP + 2`. Tie/collation-only; add to READY's order list.
- Test `test/engine-parity/slot-windows.test.ts` (in postgres-unit-arms.txt): 2 cases, bare-basename key joins
  the slot; a second name-key page claiming the basename keeps it apart. The test adds `dimension`/`value_hash`
  to listFactsByEntity rows (that read returns no slot columns), as the facts arm's pool rows carry them.
- Evidence (`evidence/mf1/`): red at part 8 `3487f1d9b2` (`red-final.log`, 0/2, PGLite declaredButNotCalled
  getPage/findExactSlug); green (`green1.log`, 2/2, rust 2 equal to PGLite); revert-red with only the early
  return put back (`revert-red.diff`, `revert-red.log`: PGLite and Postgres 2 served, `[rust]` returns no
  windows, 0/2). This is the Rust-specific red.

## Must-fix 3 and 5 DONE

See `evidence/evidence-mf35.md` and `evidence/mf3/`, `evidence/mf5/`. Short form:
- 5: Rust `read_legacy_claim_fingerprints` (WithdrawalMatcher current/locale_v2), napi, store member,
  READ_MEMBERS. 7b's refusal pin in `belief-tombstones-direct.test.ts` flipped to strict `served()` in part 8's
  tree only. PGLite names no claim (C.UTF-8: v2 == current); Postgres and Rust match the pinned RUST_V2 literal.
  No src caller added; purge.ts not wired. READY note for the 7b owner: the refusal test flips to served.
- 3: `test/engine-parity/fence-callers.test.ts` with the `track()` refusal pattern. Red at `3a206cb8c8` and
  revert-red (old fence.ts) both fail on PGLite declaredButNotCalled, not a Rust-specific message.

## Open work (in order)

1. Must-fix 7: doctor callers `src/commands/doctor/sources.ts` countPages and fetchSource sites; graduation
   listRelations and schemaVersion. Same test-first pattern (red, green, revert-red).
2. Must-fix 6: cherry-pick -x `313c718d2d742080fbf6beb55467406cf69c7369` ("Isolate ranking reads from the
   plugin bundle", adds `src/core/engine-sql/cli-reads-ranking.ts`) and
   `541ecd0a38dba658f2f57a8ff49c75bddb639e93` (plugin bundle regen). Only on
   `origin/vorflux/part8-backup-914f9cfd1b` and `part9-backup-0f9a2f55e2`; not on master, 7b or part 8.
   Ruling carry-1 B1: pick them when the ranking reads (listExactIdentityCandidates, rankEntities,
   readRankCoverage) land in part 8. They have not (0 hits in part 8 src). Waits on that port.
3. Cuts 8.2 (search, slot history), 8.4 (listFiles; files-ops-sites 10 equal), 8.5 (trust, beliefs, decide,
   withdrawals; privacy must-fix 2, Garry's same-day review at READY). Port from donor `origin/rust-engine/main`
   (`31dafce26a`).
4. Size: part 8 was about +7,529 source lines at `d07de71a46`; 8.2/8.4/8.5 likely pass ~15K. Measure against
   master (own, carried 5/6, inherited on separate lines) and send a DECISION before any split.
5. Part 9: create `vorflux/part9` from part 8 + plain merge of part9-handoff `36fedde229`; then 9.4
   (must-fix 4, doctor people-promotions).
6. A1 revert-red proofs: slot-ends `a1a1dd0852`, belief purge `daa3d33ceb`, init --rust `cd319d85db`, doctor
   callers `ab4ec24395`, collation audit `30d9b8e8fd`/`33fccf83d3`.
7. Export goldens regen + diff against the 48-entry list. Merge master before READY; next 7b merge only on
   Ember's signal. /ship on each final head.

READY text must list: SHAs; page-body-reader rows (3 earlier: hasBodylessPageVersion META, readFactRestorePage
field, store-members listInlineVersionTexts field; plus the 2 moves above); tie-only order differences
(RUST_ENGINE_INTERFACES.md "Text order", plus the sibling candidate COLLATE "C" order); part 9 dropped donor
tests and what each waits on; the 7b refusal-test note; the 3 7b-owned verify reds if still present.

## Rules (from the brief)

Report only READY / BLOCKED / DECISION / HANDOFF, each with SHAs and evidence paths. No PR, no Slack, no GitHub
comments, no messages to other sessions, no Gemini reviews. Fast-forward pushes only; no force-push, rebase,
amend, reset, stash, `git add -A`, `commit -a`. Commit as `-c user.name="Vorflux AI"
-c user.email="249966464+vorflux[bot]@users.noreply.github.com"`. Before every push:
`bun scripts/check-master-preserved.ts --no-fetch --head <sha>` = 0. No loosened tests; ratchets only fall.
Never print the environment; never pipe test output through tail/head (write to a file, then read the file).
Long outputs go to `/var/tmp/p89/logs`; long gates run in the background. One CARGO_TARGET_DIR per worktree;
`cargo clean` after each gate and at 85% disk. Hand off after at most 2 compactions.

## Machine setup (rebuild on a new machine)

- `docker run -d --name pg5441 -p 5441:5432 -e POSTGRES_PASSWORD=postgres pgvector/pgvector:pg16`; create
  database `gbrain_test` (en_US.utf8). URL `postgresql://postgres:postgres@127.0.0.1:5441/gbrain_test`.
- Worktree: `git worktree add /code/garrytan/gbrain-part8 vorflux/part8 && bun install`; symlink
  `rust/target` to `/var/tmp/p89/target-<area>`. Addon: `bun run rust:build`, then copy
  `rust/target/addon/gbrain_engine.linux-x64-glibc.node` to `/var/tmp/p89/addon-<area>.node`. The addon for
  `277a485413` equals the one for `3487f1d9b2` (must-fix 1 has no Rust change).
- Parity env: `DATABASE_URL=<pg> GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1
  GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RUST_ENGINE_ADDON=<addon>
  GBRAIN_RUST_ENGINE_ADDON=<addon> bun test --timeout=120000 <files>`.

## Scripts (`handoff-p89-3/scripts/`; copy to `/var/tmp/p89/scripts/`)

- `postmerge.sh <worktree> <tag>`: guard pipeline (prune, regen, coverage, goldens, sql-text, plugin, orphan,
  raw-sql, body-readers, silent-catch, store-boundary, guard tests, regen-all, typecheck).
- `gates.sh <worktree> <outdir>`: master-preserved, sizes, raw-SQL, rust-ci-evidence, store boundary,
  postgres-lanes, verify.
- `run-sweep.sh <worktree> <addon> <pgurl> <listfile> <outdir>`: per-file Rust-arm run, summary.tsv.
- `union.py`: union merge for list conflict files. `m86.sh` / `m87.sh`: older per-cut sequences.

## Traps

- `declaredButNotCalled` is checked per arm, PGLite first. For a Rust-specific red, revert only the gate line
  (as in must-fix 1), not the whole conversion.
- `listFactsByEntity` returns no `dimension`/`value_hash`; slot code needs them.
- A plain parityTest passes on an `engine_capability_missing` refusal: return the refusal as the value or use
  the `track()` pattern.
- `check:silent-read-catches` fails on stale rows when a conversion removes catches: run `--prune`.
- Run Rust-arm sweeps alone on pg5441; concurrent jobs deadlock on `page_write_guards` reset.
