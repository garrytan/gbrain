# Round 23 handoff (multi-user Rust Unit B; EMBER-mu-r23-1 + EMBER-mu-r23-2)

Base e5049bd9a7. Head 77af6d881a on vorflux/mu-unitB (fast-forward, 114 commits, 0 merges, no PR, no force push).
Work branch vorflux/mu-r23 (same head). Per-item evidence: `matrix-r23.md` (red / green / revert per arm; worker
hashes mapped to vorflux/mu-r23 by subject). The EMBER-mu-r23-2 items are its last section, `ruling2`.

## Lesson
A fix that changes a store contract also breaks fakes and pins in unit files outside the item's own file set. The item
workers ran their own files green; only the related rerun at the integrated head found four stale pins
(profile-core, remote-admit-dispatchers, rust-served-member-lists, rust-timeline-native-args; all head red, base green,
fixed at 1855d72d16 and 77af6d881a, product unchanged). Run the related rerun at the integrated head before the
report, and compare each red file with base. Second lesson: a parity case that reads a fallback date can fail when the
two engines seed on either side of 00:00 UTC (hidden-citation-keyword-count; named, not fixed).

## Items (test -> fix; full numbers in matrix-r23.md)
| Item | Commits | Status |
|---|---|---|
| A1 mu-149 edit_page --as held rows | c029e5ef0d -> 0626cea22f | fixed, inline and segmented |
| A2 mu-146 --as revision hint names hidden source | 7f9d4c35f3 -> d1d984389d | fixed (put/edit/append; delete does not use the hint) |
| A3 mu-109 huge deadline aborts Bun | dca4442ca9 -> e623aac43b | fixed (capped at ten years) |
| A4 mu-101/104 audience derivation stop | 8a4b3eeac1 -> 59e6872b00 | implemented in access_derive.rs; stop retired; due not moved |
| A5 mu-147 stdio admin sync_brain | 9714ae8611 -> 299098fdf3 | fixed |
| A6 mu-159 served --as include_deleted | 51b60db6ba -> 2223dacd2b | fixed |
| A7 mu-143 owner --as __all__ | 2ca59cb732 -> 66dd830e93 | fixed |
| A8 mu-142 relaxed private find --as | 1e7022409a -> 905e8799a6 | fixed |
| A9 mu-140 open_loops all_sources | 0b0931d163 (test only) | not real; probe committed green |
| B1 mu-151 putPage through enclosing handle | 38abe75d52 -> 1add914689 | fixed; reverted only with B2+B3 (same hunks) |
| B2 mu-170 ended child handle writes | 9613d779e5 -> f5a328ed63 | fixed |
| B3 mu-154 rolled-back continuation writes | a14c1ae394 -> 6171e12729 | fixed |
| B4 mu-160 store-returning members order | 7b977743c1 -> ad76ad6398 | fixed (chronicleStore + 2 more) |
| B5 mu-153/164 backfillSearchVectors class | ce2c79c44a -> 44274d14c4 | fixed |
| B6 mu-127 invalid date aborts txn | 0bcf3cda39 -> d92e3cfec3 | fixed (TS failed-statement) |
| B7 mu-158 commit after abort | a4679a5748 -> 4d8e5138f4 | fixed |
| B8 mu-157 hidden rollback revision_conflict | f0da148f62 -> 078798f541 | fixed |
| B9 mu-172 rollbackSavepoint failure | 9a0df0ca33 -> 87409a1057 | fixed |
| B10 M13 single-writer rollback failures | e22d947dbc -> 7b2f2e5eb6 | fixed |
| C1 mu-173 keyword-paging offset | db39e47b0d -> fb627a6dc6 | fixed |
| C2 mu-144 served household_due | 64b9c7ae13 -> ff1cf2a12d; 6490337e92 | empty brain fixed; non-empty served is a pinned named stop (residual) |
| C3 mu-156 served stateful delta | 8ae49af281, 17b044b7af -> 46f4947ea8 | fixed (claim-namespace cursor) |
| C4 mu-175 entity-source raw read | 324c44991d -> 2be6cd9ef3 | fixed |
| C5 mu-174 / mu-141 raw reads | a01d57ad4c -> f42c56131b; 797a04208c -> 9f376f0ecd | typed member; named capability stop |
| C6 listPages NUL bound | 6d24ceaa29 -> 2a9f38ad5f | fixed |
| D1 mu-110 / D2 mu-108 int ranges | 716083a8ca -> 46e9db9dbb | fixed; Rust-side reverts in ruling2 |
| D3 mu-107 fractional cursor | efa1550104 -> 138acd841f | fixed |
| D4 mu-111 / D5 mu-112/113 | 98cbf7dc2f -> cf86a1752f | fixed |
| D6 mu-116 stale timeline vector | 1bfa4525e5 -> bc0652225d + 311b1ef167 | fixed |
| D7 mu-117 ms compare | aef5d44e0c -> 804d2d32d6 | fixed |
| D8 mu-118 ILIKE folding | 3861ee1594 -> 1e10b67efd | fixed |
| D9 mu-120/168 tag order | 5668764ecb -> dff21c270c | fixed |
| D10 mu-121/123 listPages offsets, empty filters | 0a21d6cbd0 -> 2a9f38ad5f | fixed |
| D11 mu-122 NFD->NFC fallback | 7d677ba610 -> e3cb4a2c7d | fixed (Rust pin was the bug) |
| D12 mu-129/132/130, mu-131 | 6327e543e2, e425c56baa -> 2ff5d66ffd | fixed |
| D13 mu-162 trajectory profile filter | a777c0b1d3 -> 589a9e810e | fixed (filter in store) |
| D14 mu-163 CJK OR groups | c6685d18a8 -> 80c6a221b6 | fixed |
| D15 mu-169 rejected index value | 34ba3b8ed4 -> 716b661ed5 | fixed |
| E scanner mu-105/133/134/135/138/139 | 23d058cbf5 -> 5df0a88e26 | fixed; counts unchanged, no SCANNER_VERSION bump |
| E mu-155 reindex tick | 27e8a4c651 -> eaf63163bb | fixed |
| E mu-145/148/161/166/167, mu-114, mu-124, mu-165 | - | residuals (named) |
| E mu-125/126/128/187 | - | intentional, named, no change |
| F1 mu-182 / F2 mu-183 | 4911ad8c39 | fixed; real Postgres arm 14/0 |
| F3 mu-176..181, 184..186, 189, 102 | test-only commits | tightened; each red on its probe mutation |
| F3 mu-188 | 6f977b2552 | part done; Postgres no-write pin residual |
| F3 mu-190 keyword read bound | 141ef05f99 -> b353d69700 | fixed |

## Ratchet (check:remote-flag-reads at head, rc=0)
519 rows, 758 reads, ceiling 758, ceiling-ops 184 (all unchanged), OPEN 0. SCANNER_VERSION stays 2, no marker.

## Pin changes
None loosened; no skip/only/todo/#[ignore] that hides a case. Three new Rust-addon test files use the repo's existing
addon-presence guard (`skipIf(!HAVE_ADDON)`, as in 81 base files); every run here had the addon, so they ran.
Pins edited, each named with the fix that made it stale: K4 probe putPage -> setConfig (B1: SQL refuses putPage there);
AUDIENCE_DERIVATION_STOP retired (A4 implemented); Rust tests/pages.rs NFD->NFC pin (D11: the pin was the bug);
owner-ipc and remote-admit-paths side-write lists gain the three session-state writes (C3); D3 tally 5 -> 6; page-body
baseline row moved to the shared helper (D6 integration); backfill-order `range` removed (type fix);
local-only.tsv `readDeltaSessionRow` row removed (C3); remote-admit-dispatchers reach list + `{ txn }` pins (A6,
B2/B3; stricter, mutation-checked); profile-core fakes honour `excludeProfile` (D13; stricter, mutation-checked);
rust-timeline-native-args whole-bound `pages: []` (D6). Coverage and tally rows rise only for new cases.

## Gates at the final head (77af6d881a)
rc=0: typecheck, check:regen-all (25 artifacts fresh), build:llms, check:remote-flag-reads, check:openclaw-plugin,
check:remote-privacy-reads, check:chunk-visibility, engine-sql-ratchet, engine-sql-dynamic, engine-sql-brands, jsonb,
jsonb-params, postgres-lanes, getpage-scope, engine-dynamic-import, test-isolation (+ --as-parallel iso-c1/c3/k4/a4a/b/c),
serial-files, classify-tests, format-rust-served-set --check, guard-self-test.
Same as base: page-body-readers 5; module-size 4; function-size 3 (same files as r22).
Rust (unchanged since bc0652225d / 311b1ef167): `cargo clippy --all-targets --locked -- -D warnings` rc=0;
scripts/cargo-tests.sh (CARGO_PROFILE_DEV_DEBUG=0): gbrain-store 289 targets 4123 pass / 0 fail;
gbrain-napi 3 targets 56 pass / 0 fail.

## Related rerun (list `rerun-files.txt`, 1302 files = r22 list + round 23 new and touched files)
Run at e5ff66f3fa (head addon); pg shards finished at 01:50 UTC. Each head-red file rerun at e5049bd9a7 (wt-base, base
addon; scripts/base-cmp.sh).

| Arm | Head files / pass / fail / red | Head-red files at e5049bd9a7 |
|---|---|---|
| pglite | 1302 / 16859 / 148 / 41 | 33 same files, same counts; 8 differ (below) |
| pg | 520 / 4350 / 13 / 10 | same 10 files, same counts |
| embedded | 252 / 1766 / 0 / 0 | none red |

The 8 pglite files that differ: profile-core 33/3, remote-admit-dispatchers 33/2, rust-served-member-lists 5/1,
rust-timeline-native-args 4/1 were stale pins, fixed after the run (now 36/0, 35/0, 6/0, 5/0);
persistence-consumer-scheduling 46/1 was a flake (47/0 on a head rerun, 47/0 at base); gpt9-receipts-engine-parity
head 3/2 vs base 2/3 (the r22 pattern); rust-store-read-lane 0/2 and rust-engine-spelling-probe-purge 1/1 load
rust/target/addon directly and skipped at base without it: with the base addon they are 0/2 and 1/1 at base too
(rust-store-read-lane needs a --test-hooks build). No file newly fails at the head.

## Served sets (J=2, head addon, full sets at 9cbf7a2d5f)
349 of 349 files on each route; env and config: 5 red, all base red with base counts: credential-grant-writes 5/1,
remote-links 8/2, served-remote-oauth-principal 7/2, served-remote-write-requests 13/2, unbound-claim 2/1.
served-remote-skills-catalog is now 4/0 (2/1 in r22). After 9cbf7a2d5f only test files changed; the changed served
case (ops-r23-remote) is 3/0 on env and config at 6490337e92.

## Self-check (scripts/selfcheck.sh, workflow env, no DATABASE_URL)
At 77af6d881a, both shards: mode proof 3/0 each; shard 1/2 and 2/2 rc=0, failed=0 mismatch=0 fence_missing=0
(709 files: 355 + 354). The earlier shard 1 reds at e5ff66f3fa (coverage.tsv, the midnight flake) are gone.

## Census
`bun scripts/rust-census/census.ts` at e5ff66f3fa (head addon), Postgres arm on.
cli 279: 234 equal, 19 differs, 13 refused, 0 crash, 13 skipped; mcp 194: 175 equal, 5 differs, 14 refused, 0 crash;
member 194: 179 equal, 5 differs, 10 refused, 0 crash. Against the committed report: 1 Rust and 2 Postgres status
changes, all seeding timing: `cli sync --repo {repo} --no-embed --json` (only `$.out.watermark.indexed_through.commit`
differs; each arm builds its own fixture repo and the commit SHA hashes the commit second; a sync-only rerun is equal)
and `salience --json` (same row as r21 and r22).

## Sizes vs e5049bd9a7
src 36 files +508/-164; rust 20 files +696/-108; scripts 4 files +38/-12 (source total 60 files +1242/-284);
test 58 files +2860/-185; docs 1 file +9/-6. Whole diff 121 files +4305/-665. Largest source files: access_derive.rs +167/-5,
link_temporal.rs +81/-0, cjk.rs +72/-9, served/session-state-policy.ts +70/-0 (new), served/engine.ts +55/-14,
clone-calls.ts +55/-4.

## Disk
`df -h /code` at 02:16 UTC: /dev/nvme1n1 98G, 26G used, 68G free, 28% (after the 13 worktrees, 26G, were removed;
51G / 55% before). One target dir; cargo with debuginfo off; no ENOSPC.

## Residuals (named)
C2 non-empty served household_due (pinned typed stop at listActiveAccessMembers; needs an owner-IPC member-list read
plus a server scope check; owner multi-user Rust unit B, due 2027-01-15). C3 min_trust: DECISION for Ember (see report).
mu-145, mu-148, mu-161, mu-166/167 (typed capability stops, need native members). mu-114, mu-165 (session time zone),
mu-124 (NUL/date SQLSTATE text). G4 other parse_date callers (listed in matrix e section). mu-188 Postgres no-write pin.
UTC-midnight flake in hidden-citation-keyword-count. rust-store-read-lane needs a --test-hooks addon. Base failures above.

## Scripts (`scripts/`)
arms.sh, gates.sh, cargo-tests.sh, base-cmp.sh (needs an absolute list path), rerun3.sh (sharded related rerun),
served.sh, selfcheck.sh / selfcheck-one.sh, merge-matrix.py (worker hash -> head hash by subject).

## Next step
Gemini pair review of 77af6d881a; Ember rules on C3 min_trust and the C2 non-empty stop.
