# Handoff: rust-anything audit follow-through (gbrain Rust port)

Written 2026-12-12 ~09:05 UTC (Dec 12 ~1:05 AM PST) by the outgoing session, under rotation rulings
EMBER-audit-rotate-1 and EMBER-audit-rotate-2. Orphan branch `vorflux/rust-audit-handoff`; nothing to merge.
Approval for all work: write it in PR text as "owner go-ahead, Dec 11 2026" (no names, no chat IDs).
Every PR body carries: "Ember (an agent session) opened this PR through the sandbox's GitHub login, so GitHub
shows the repository owner's account as its author." Source audits are named "an outside Astra 6.3 audit".

Evidence on this branch:
- `briefs/` - worker briefs (common, ship, textfix-landing, edge-followup, edge-errors-ruling, process-astra, ...).
- `astra/` - the outside Astra 6.3 audit sections per area (a-11476, a-11480, a-lint, a-text, a-proc).
- `textfix/` - text-rules PR files: title.txt, body.md (SHIP_RECEIPT: pending), repinned-tests.md, receipt-cmds.sh
  (template, not runnable as is), lane scripts, final parity/clippy log tails, scope and range probes.
- `edge/PROGRESS.md` - per-item state of the 11476 follow-up; `edge/astra004-option.patch`.
- `gates/RESUME.md` - process items 01-04 resume notes.
- `parity-scratch/`, `lints-scratch/`, `scripts/` - older evidence from the first handoff draft.

## Master and merged PRs
Master is now 1cbb948a859aa3be1b278fef97e79e5251b34557 (squash of PR 11490).
| PR | State |
|---|---|
| https://github.com/garrytan/gbrain/pull/11467 | MERGED (review traps docs; items D1, G, H, I) |
| https://github.com/garrytan/gbrain/pull/11476 | MERGED as 6eb120f7b9 (parity edge inputs, item C1) |
| https://github.com/garrytan/gbrain/pull/11480 | MERGED, master ffab42f2bb (store panics to typed errors, item F1) |
| https://github.com/garrytan/gbrain/pull/11490 | MERGED as 1cbb948a85 (workspace lints, lint half of item A) |
Open PRs from this work: none.

## Branches (all pushed with plain pushes, never force-pushed)
| Branch | Pushed head | Contains 1cbb948a85? | State |
|---|---|---|---|
| rust-engine/text-rules-astra-fixes | 99e0cbade378eddd8ac90526f69c7298c02b9276 | no (base ffab42f2bb) | fixes done, parity green, no receipt |
| rust-engine/parity-edge-followup | 4428c1f09eef256fba6ce9800ba9e7a1f1b1e8b6 | no (has ffab42f2bb) | decision 1 done, decision 2 waiting |
| rust-engine/addon-pr-head-checkout | ff55f2858c8693b1beb12a05bd1c1fed2542abda | no | item 01 code+test done, paused |
| rust-engine/parity-gate-tightening | ffab42f2bb99736068296e6851e0315d537d35cb | no | empty (equals old master), paused |
| rust-engine/text-rules-module | 75bd3b3f7bfc940ddee04445a4d2e5f9eeae3c75 | no | B2 module; keep for crate-split PR |
| rust-engine/lint-ratchet | e201ba16328f961d2dd16eeaa7832f5a70f74fe8 | no | reference only for ratchet redesign |
| rust-engine/mutant-audit-nightly | 5710f4b6ad79322fa1ab929e5c9ed6a38cf48cc5 | no | E1; no /ship, no PR |
| rust-engine/store-panics-to-errors | ab033436da3d49e3eb3d00880d8f96d8f6d10f8c | - | merged (PR 11480) |
| rust-engine/workspace-lints | 440ce8061cf717ca508676ffd7d85f1dfe304400 | - | merged (PR 11490) |
| rust-engine/parity-edge-inputs | 4d010220a34079edc6c4c43ed91d42cc5a98c544 | - | merged (PR 11476); do not touch |
Both PR-bound branches need ONE plain merge of current origin/master (1cbb948a85 or newer) before their full-ci ask.

## Order of remaining work (ruling EMBER-text-rules-landing-1, item 7)
1. Text-rules fix PR (rust-engine/text-rules-astra-fixes).
2. 11476 F1-F9 + ASTRA-004/005/006 follow-up (rust-engine/parity-edge-followup).
3. Process items ASTRA-01..04 (paused until 1 and 2 are both READY; keep two workers at most).
4. Ratchet redesign (check-only count guard), if time allows.

## 1. Text-rules fix PR - ruling EMBER-text-rules-scoped-1 (option a)
State at 99e0cbade3 (base master ffab42f2bb). Commits, red first:
ac810ae9ec red ASTRA-001; d904f75514 red ASTRA-003 unscoped; 7c2e76b004 red gap 2; e564338476 red gap 1 (3-engine
scoped case); 60f167e44a fix ASTRA-001 (one ECMAScript number formatter; js_number_plain deleted); 80c3f109f6 fix
ASTRA-003 (+ corrected legacy-guard/scope test, adapter digest); d4f3cd2a8a fix gap 1 (adapter refuses scoped
offset >= 42,949,672 with engine_capability_missing, message names the limit); 3660b9cf0c fix gap 2 (vector range
message via the shared formatter: "1e+39" is out of range for type vector, 22003); 6a564da72c docs; a type fix in
the scoped parity case; 99e0cbade3 changelog fragment. Diff vs master: +1377/-52 (478 lines are fixture JSON).
Checks at the fixed code:
- Full `test/engine-parity/` + `test/js-number-fixture.test.ts` on 3 engines: 1400 pass, 1 todo, 0 fail,
  1401 tests across 280 files, 1918 s, exit 0 (`textfix/final-parity-tail.txt`). Addon built before the changelog
  commit, which changes no Rust.
- cargo `--lib vectors::` 43, `js_number` 2, `--test vectors` 8, `--test facts` 24: pass. clippy -D warnings: pass.
- typecheck: pass. check:regen-all: pass (26 artifacts fresh).
- Ship pre-check: NOT done. /ship preflight run `ship-textfix-1` was killed because its pregate entered the
  2235-file bun lane. No review passes, no SHIP_RECEIPT. Run record `ship-textfix-1` is still open.
Left to do:
- Plain-merge origin/master (1cbb948a85+), then rerun affected cargo tests + the full parity suite at the final head.
- `bun run verify`, `check:module-size` (not run).
- Per-fix revert-red runs: not run; the body says "the same tests ran red on the unfixed code" (red commits).
  Either run the revert-red checks or keep that wording.
- Real /ship to a SHIP_RECEIPT naming the final head (use a narrower lane set, pregate `--timeout 3600`; if the
  pregate test stage cannot finish, omit `--pregate` from receipt write - it refuses PREGATE_INCOMPLETE otherwise).
- Body must name the loss: "In rare states SQL returns [] and Rust refuses." and that matching SQL's scope-share
  estimate is a design follow-up tracked by the owner; refused options b (design change, still differs on the first
  call) and c (split, breaks the same-PR rule). Re-pinned tests table: `textfix/repinned-tests.md` (old pin,
  captured PGLite and Postgres 17 output, capture command). Named loss: hnswIterativeScan 'off' and pgvector < 0.8
  not modelled.
- Captured texts: unscoped 3e9 -> 22023 `invalid value for parameter "hnsw.max_scan_tuples": "6000000200"`;
  scoped 1e21 -> 2e+21 / 3e+21 / 8e+21 / 5e+22 by scope share; scoped 42,949,672 -> SQL `[]` for all/large/mid,
  tiny refuses `2147488600` (Postgres 17 `[]` on first call). Rust refuses all of them.

## 2. Parity follow-up - ruling EMBER-parity-followup-errors-1 (full text: briefs/edge-errors-ruling.md)
Done before the ruling (see `edge/PROGRESS.md`): F1-F11 red/fix pairs and mutation proofs; ASTRA-005 FALSE (Rust
skips an unresolved destination like the SQL join); ASTRA-006 FALSE vs PGLite (Postgres en_US orders source ids
differently; Postgres cases check count, members, limit).
Decision 1 (done at 4428c1f09e):
- NaN confidence: red 7dd9250811, fix e1ba35664c. Rust insertFact raises SQLSTATE 23514 with the same constraint,
  table and message. No divergence row.
- Empty body over a stored page, slug with NEL: Postgres arm now records its code; per-arm pinned codes; new
  `test/engine-parity/edge-error-surfaces.test.ts` shows CLI --json and MCP envelopes byte-identical on 3 engines
  (passed first time; a planted Rust mapping fails it); two divergence rows in
  `test/rust-expected-divergence/typed-error-codes.tsv`. edge-inputs: 86 pass, 0 fail on 3 arms; tally 81 compared,
  0 refused, 2 diverged.
- Finding for the body (named follow-up): the `put_page` operation does not run on Rust (stops at executeRaw,
  engine_capability_missing, needs raw_sql). The operation-level cases run on PGLite and Postgres only.
Decision 2 (2a accepted, keep 38e1a9733a) - WAITING, not started:
  (i) red first: show the 6 tie cases fail or are nondeterministic on at least one SQL arm without 38e1a9733a;
  evidence in the body. (ii) behavior-change row: SQL engines now break fan-out ties by edge text, as Rust does.
  (iii) new key compares like the path key above it; on Postgres en_US use the ASTRA-006 treatment; name it; do NOT
  add COLLATE to the existing key. (iv) links.test 32/32 and the tie cases pass on 3 engines; loosen nothing.
Also left: changelog line for the NaN fix; rerun coverage/harness tests after the regenerated coverage.tsv; full
gbrain-store crate (keep the target under 30 GB: CARGO_INCREMENTAL=0, -j 4, per-target runs); full parity suite on
3 engines at the final head; check:regen-all; verify; plain master merge; /ship run ship-edge-1 to a real receipt;
title.txt / body.md / receipt-cmds.sh in a ship dir. Not verified: segmented-page empty-overwrite message wording
("N bytes, segmented" in TS vs "segmented" in Rust, pages.rs ~1313).

## 3. Process items ASTRA-01..04 (brief: briefs/process-astra.md; resume: gates/RESUME.md)
- 01 CONFIRMED (.github/workflows/rust-addon-required.yml:61,68 checkouts had no ref): red 0b34a53e0b (6/6 fail),
  fix ff55f2858c (`ref: ${{ github.event.pull_request.head.sha || github.sha }}` + a HEAD equality step). Revert-red
  done. Left: typecheck, regen-all, verify, master merge, /ship ship-gates-01, PR.
- 02 CONFIRMED (test/engine-parity/harness.ts:521, :541), 03 CONFIRMED (test/rust-cli-parity.serial.test.ts:115-151),
  04 CONFIRMED (same file :160-167, :283-290). No code yet. Branch rust-engine/parity-gate-tightening is empty.
- ASTRA-05..07 stay with Ember main.

## 4. Ratchet redesign (ruling EMBER-audit-lint-split-1)
Not started. Own check-only PR: no --write mode, no temp files, counts from `git grep`; fail when a count rises and
when a table row is stale-high; red tests for an increase, a stale-high row, a new file, a renamed file, a deleted
file. Branch rust-engine/lint-ratchet (e201ba1632) is reference only.

## Open findings (not in any branch yet)
- pg_space: vectors.rs (~517) is ASCII-only but its comment claims Postgres `[[:space:]]`; also facts.rs (~1090)
  and trust/fingerprint.rs:66. Needs a parity case.
- C1 case 4: getPage slug retry differs (pages.rs read_page_snapshot lowercase/NFC retry vs exact match in
  src/core/page-state/snapshot.ts). Case 1 (PGLite drops a leading BOM) is pinned per engine; PGLite not changed.
- ASTRA-007 (text-rules audit): searchVector.stale vs Postgres - a note.
- ASTRA-005 follow-up: should a retained record with a missing id mapping refuse with store_corrupt? Not settled.
- engine-swap-cli in the full suite: one runner over 588 files hit the 600000 ms kill (1448 pass, 0 fail); the file
  alone passes 47/47. A timeout, not shared state.

## Cleanup still owed
- gstack run records still open: `ship-textfix-1`, `ship-lints-4` (PR 11490, merged), plus older `ship-lints-3`.
  Abandon with `gstack-ship-run abandon --run <id> --by <lane> --reason "<line>"` once the 60-minute beat window passes.
- Budget runs not closed: ship-20261212T055107-a91dc2 (11480), ship-20261212T045500-dcfbfd (11490).
- Machine state at handoff: worktrees /var/tmp/ra/wt-textfix, /var/tmp/ra/wt-edge-followup, /var/tmp/ra/wt-handoff;
  target dirs /var/tmp/ra/target-textfix (~4.6 GB), /var/tmp/ra/target-edge (~0.9 GB, release addon only).
  Postgres 17 on 127.0.0.1:55433 (data /var/tmp/ra/parity-scratch/pg/data, /usr/lib/postgresql/17/bin/pg_ctl);
  databases gbrain_test, gbrain_test_textfix, gbrain_test_edge, gbrain_test_gates (maybe). A new machine starts
  without these; rebuild from the branches.

## Process notes
- Publish recipe (vflux pr create has no access here): `gh pr create --repo garrytan/gbrain --base master --head
  <branch> --title "$(cat title.txt)" --body-file body.md`; label with `gh api -X POST
  repos/garrytan/gbrain/issues/<n>/labels -f 'labels[]=rust-engine'`; run receipt-cmds.sh with the PR number;
  replace `SHIP_RECEIPT: pending`; PATCH the body from a JSON file; then `gstack-ship-receipt read --pr <n>
  --check-prose` (expect all match) and `gstack-ship-receipt result --pr <n>` (expect status=complete).
- Receipt carry after a master merge: push, wait until the PR head API shows the new SHA, then
  `gstack-ship-receipt carry --pr <n> --base master --head <sha> --allow-repo-commands` (dry run first); PATCH the
  body with the HOST_PUBLISH body-file; prove the product diff is unchanged (`git diff <master> <new>` equals
  `git diff <merge-base> <old>`).
- Disk: cargo debug build dirs grow past 100 GB in this repo (the disk hit 100% once). Use CARGO_INCREMENTAL=0,
  -j 4, per-target `cargo test --test <name>`, and delete debug/build after each step. Keep at most 2 workers.
- Never pipe test output through tail/head; redirect to a file first.
