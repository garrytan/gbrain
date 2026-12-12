# Part 8 evidence 9: w82m checkpoint (head d99c4150b9)

Head: `d99c4150b9` on vorflux/part8, vorflux/part8-links and vorflux/part8-w82fix (plain fast-forward from 72bca24b1c;
part8 moved a2f5fed0c2 -> d99c4150b9). No Rust change since 72bca24b1c, so the addon built at 72bca24b1c serves the runs.

Postgres: pg16@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f (PG 16.16, glibc 2.36), ports
5442/5443. A glibc 2.41+ Postgres refuses the shadow seed (fail-closed, master en-us-v1 table).
Every verify ran with PART5_RULE409_REACHABLE_PRODUCT=1.

## Commits (72bca24b1c..d99c4150b9)

| SHA | What |
|---|---|
| 9b525d48f3 | Test: a held harness pause is seen through a second copy of the module (red 2/1) |
| 4716ae898e | Held pause mark lives on the engine object (non-enumerable symbol slot), not a module WeakSet |
| b6d082fd27 | chunk-visibility baseline rows lowered by `--prune` (2->0, 4->3, 8->7); rows only shrank |
| a4bbb235c7 | Eval text scan and owner-reach SQL built only from vetted pieces; SQL byte-identical |
| e5364da85e | Typecheck accepts the second-copy import in the held-pause test |
| d99c4150b9 | doctor.test.ts stub engines get readDoctorSources / listOwnedContentRows / readLastSyncJob |

## Red / green / revert-red (logs/w82fix/proofs/)

| Item | Red | Green | Revert-red |
|---|---|---|---|
| held pause test | 2 pass / 1 fail | 3/0 (15/0 with SQL pins) | 2/1 |
| check:core-world-reads | 1 violation | ok, no baseline row | 1 violation |
| check:chunk-visibility | 3 stale rows | ok (134 covered, 69 baselined) | source at a2f5fed0c2 with pruned rows: red |
| check:engine-sql-dynamic | 6 splices | ok (296 files) | 6 splices |
| rerank-concurrency | 19/2 one process | 21/0 serial file in own process | 19/2 |
| doctor.test.ts | 72/33 | 105/0 | 72/33 |

Totals: 6 red, 6 green, 6 revert-red.

## Rerank-concurrency root cause

Not a product bug. Bisect (logs/w82fix/bis-*.log): test/mcp-backup-nag.serial.test.ts mocks
`hybridSearchCached` with a top-level `mock.module`, which leaks into later files in the same bun process. The repo
contract (scripts/run-serial-tests.sh, run-unit-shard.sh) runs each `*.serial.test.ts` in its own process. The round 8
harness `pt.sh` ran all 124 files in one process. scripts/pt.sh now runs each serial file in its own process, as CI does.

## Doctor stubs

Part 8 moved three reads behind engine members: `readDoctorSources('freshness')`, `listOwnedContentRows`,
`readLastSyncJob`. The stubs return what master's executeRaw catch-all fed those reads: the roster rows, the same rows
for owned content (filtered out by ownedReceipt as before), and no sync job (master's source row carried no job_id, so
master read it as none). The throwing engine also throws from readDoctorSources. No assertion changed; no production
change.

Other test files, byte-identical or near to master, that pass on master 60489e6678 and fail at part 8 (logs/w82fix/stubscan/):
- test/doctor-sync-freshness-working-tree.test.ts 0/4: stub engine lacks the moved members (sync freshness path).
- test/doctor-sync-policy.test.ts 11/1: legacy fallback test intercepts executeRaw only; readDoctorSources bypasses it.
- test/extract-rollup-schema-diagnostics.test.ts 6/1: owned-content error injected on executeRaw; listOwnedContentRows bypasses it.
- test/migration-host-work-owed.test.ts 23/1: a failing policy read is no longer seen; conflicts reported.
- test/part7-exact21-caller-output-capture.test.ts 13/3: stubs lack readSupersessionReplacement, lockSourceRow, listWithdrawalSlugs, listPurgedPageFactCandidates.
- test/pathological/d9-dream-summary-overwrite.test.ts 4/1: expected file=true, got file=false and drift=false.
- test/setup-verify-hardening.test.ts 27/1: case #10, the probe page has title undefined.
The first three are doctor-path stubs and take the same fix as doctor.test.ts. The other four belong to their member migrations.

## Checkpoint runs

- ckpt.sh at e5364da85e on gbrain_test_pin_2: install 0, postmerge 0 (no regenerated diff), targeted
  2239 pass / 0 fail (118 shared + 7 serial processes), gates 0, verify 111 pass / 0 fail / 1 self-skip
  (check:moved-skills, same skip as evidence 8).
- gates at d99c4150b9: all 0; verify 111 / 0 / 1 skip.
- Rust arm of the hand-resolved conflict tests and helper users: 223/0 (logs/w82fix/handresolved-rust.log).
- fmt 0, clippy 0 (logs/w82fix/fmt.log, clippy.log). tsc 0.

## Known limits

- docrows reads the truncated --edges items (6 items plus "+N more"); 59 empty cells is the 7b carry; 7b SF6 owns the fix.
- The cli-contract red is inherited from master.
- The seven test files above stay red at d99c4150b9.
- The targeted list (testlist-w82fix.txt) does not hold test/doctor.test.ts; it ran on its own (105/0) and in the Rust-arm run.
