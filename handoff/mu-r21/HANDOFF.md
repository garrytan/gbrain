# Round 21 handoff (multi-user Rust Unit B; EMBER-mu-r21-1 + EMBER-mu-r21-neon7-1 + EMBER-mu-r21-carbon7-1 + EMBER-mu-r20-stoppin-2)

Base 294d9b2c3c. Head 3a7e88edec on vorflux/mu-unitB (fast-forward, 25 commits, 0 merges, no PR, no force push).
Work branch vorflux/mu-r21 (same head). Per-item evidence: `matrix-r21.md` (red / green / revert per arm).

## Lesson
A served-arm test run without `GBRAIN_TEST_RUST_MU_ARM=env` (or `config`) runs the plain Rust arm, and the
multi-user files fail for that reason alone (multi-writer-conformance C03-C06: "the plain Rust arm ran a multi-user
store"). arms.sh now sets it on the served and config arms. Second lesson: the Rust tally rows for
transaction-settings-order (5, file had 7) and timeline (37, file had 38) were stale at base; regenerate the parity
lists in the same series as any new parity case.

## Items
| Item | Commits (test -> fix) | Status |
|---|---|---|
| K1 MUST core block floor for a key acting for another member | 1145939187 -> f994c8b5be | fixed; corrected pin (bob-key obo carol kept -> dropped) |
| N6 owner lookup inside the wrapper | e25a503bb8 -> e7cbcfa0df | fixed |
| K2 = N5 MUST enclosing-handle calls inside a nested callback (served) | 40306e2095 -> f0487ef914 | fixed; AST pin 2 lines named; embedded has no gap |
| N4 rollback write_conflict | 7e7aad2c7a -> 4f5d2c07a2 | fixed; wait-die retry and the 5 r20 served files green |
| K4 innermostNestedChild other-engine entry | 192469f94c -> 607472f6fb | fixed |
| N1, N2, K3, K5a, K5b, N3 (ratchet) | c32a9e6e4a -> 2551efee2c, dd5669b542, d9dbdd3cb0, 7c60391723 + 8bf9f8b7e1, f1288b5893, 1515f47431; header ac507ce0a8; structural-suites 6088b56b9a | fixed; no count rise, no scope-change commit |
| K6 timeline date parity (a)-(d) | 5253804684 -> 3fc3b9787d | fixed, (d) included |
| Stop pin collate-persistence-b | 6321297014 | extended once to 2026-12-19 (residual) |
| Parity lists | 67d2a54eb6 | coverage.tsv + tallies regenerated |
| Typecheck (K2 test tuple type) | 3a7e88edec | fixed |

## Ratchet (check:remote-flag-reads at head, rc=0)
519 rows, 758 reads, ceiling 758, ceiling-ops 184 (all unchanged). WRITE-TRUST 195 rows / 295 reads, TRANSPORT 256 /
386, COMMENT 68 / 77, OPEN 0. No scope-change commit (N3 and K5b raised no count; SCANNER_VERSION not bumped).
test/check-remote-flag-reads.test.ts 55/0.

## Gates at the final head (3a7e88edec)
rc=0: check:regen-all, build:llms, check:remote-flag-reads, check:openclaw-plugin, check:remote-privacy-reads,
check:chunk-visibility, engine-sql-ratchet, engine-sql-dynamic, engine-sql-brands, jsonb, jsonb-params, postgres-lanes,
getpage-scope, engine-dynamic-import, test-isolation (plus --as-parallel on the C1/C3 files and the new
rust-nested-callback file), serial-files, check-remote-flag-reads test, classify-tests, typecheck,
format-rust-served-set --check. Same as base: page-body-readers 5; module-size 4 (serve-http 953, hybrid 1566,
error-registry 1712, facts 1507); function-size 3 (publishMutation 310, connectServed 312, sessionCalls 305).
served/engine.ts 240 -> 250 lines (under its cap). Cargo: gbrain-store --lib timeline 59/0 (revert 55/4); clippy clean.

## Related rerun (list `rerun-files.txt`, 1105 files = r20 list + rust-nested-callback + 7 served-engine importers)
Run at 3a7e88edec (wt-head, head addon). Each head-red file was rerun at 294d9b2c3c.

| Arm | Head files / pass / fail / red | Head-red files at 294d9b2c3c |
|---|---|---|
| pglite | 1105 / 13990 / 138 / 34 | same 34 files, same counts, except entity-card-perf.slow (head 5/1, base 4/2, perf budget) |
| pg | 472 / 3955 / 14 / 11 | same 11 files, same counts |
| embedded | 227 / 1605 / 0 / 0 | none red |

r20 head totals: pglite 1097 / 13908 / 139 / 35, pg 470 / 3943 / 14 / 11, embedded 225 / 1596 / 0 / 0. rust-arm-harness
is no longer red (stop pin). The scratch databases must have "test" as a name segment (gbrain_rr_test_pg0 etc.);
the db guard refuses other names.

## Served sets (J=2, head addon, full sets at 3a7e88edec, 347 of 347 files each)
- env: 6 red = the base-red files with base counts: credential-grant-writes 5/1, remote-links 8/2,
  served-remote-oauth-principal 7/2, served-remote-skills-catalog 2/1, served-remote-write-requests 13/2,
  unbound-claim 2/1. collate-persistence-b is now 24/0 (was 23/1; the stop-pin row).
- config: the same 6 with the same counts; collate-persistence-b 24/0.

## Census
`bun scripts/rust-census/census.ts` at 3a7e88edec (head addon), Postgres arm on, concurrency 3, 1421 s (under load).
cli 279: 235 equal, 18 differs, 13 refused, 0 crash, 13 skipped; mcp 194: 175 equal, 5 differs, 14 refused, 0 crash;
member pass 194: 179 equal, 5 differs, 10 refused, 0 crash. Same totals as r20 and the committed report. Row by row
(472 keys): 0 Rust status changes; 1 Postgres cell change, `salience --json` (equal -> differs) from seeding
timestamps one second apart under load (updated_at and the recency score), not code. The committed report was kept.

## Sizes vs 294d9b2c3c (source only)
src 3 files +48/-21 (core-sources.ts +24/-11, served/engine.ts +17/-7, nested-callback.ts +7/-3); rust 2 files
+292/-34 (timeline.rs +254/-16 includes its unit tests, clock.rs +38/-18); scripts 2 files +76/-21
(check-remote-flag-reads.ts +75/-20, structural-suites.tsv +1/-1). Total 7 files +416/-76. Whole diff 18 files
+990/-102.

## Residuals (named)
- neon r6 author's residuals as ruled.
- neon r6 NOTE 8: readableDeleted on a --as preview fails closed to [] (previewFloor gap, no leak).
- The SQL backfill range-0 loop in migrations is not touched.
- postgres.js `::date` parameter trap (finding 8c4b0af9): the K6 Postgres arm compares only texts the driver passes
  unchanged.
- C4 named-zone and one-digit-minute-zone refusals; K6 still refuses 3-digit day and 3/5-digit years (pinned in
  parse_date_refuses_the_date_shapes_it_does_not_read_yet).
- whole() above 2^53-1 and -0 folding (as named).
- Flaky census rows under load (sync in r19/r20; salience Postgres cell this run).
- Stop pin collate-persistence-b extended once to 2026-12-19; lane LM owns typing the read. No second extension.
- The K2 red commit 40306e2095 fails typecheck (test tuple type; fixed at 3a7e88edec). The K6 red commit has an
  octal_escapes clippy error (test only; clean at the fix).
- Stale tally rows at base (transaction-settings-order, timeline) were corrected in 67d2a54eb6.
- Base failures above (module-size 4, function-size 3, page-body-readers 5, 6 base-red served files, base-red rerun
  files). Base cargo fmt drift in files this round did not touch.

## Scripts (`scripts/`)
Same as r20; arms.sh served and config arms now set GBRAIN_TEST_RUST_MU_ARM; gates.sh adds iso-k4.

## Next step
Gemini carbon + neon round 8 on 3a7e88edec.
