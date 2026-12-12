# Part 8 evidence 13: lanes audit batch 1

Head: vorflux/part8-audit @ dfa5fca286 (base vorflux/part8 30ff4ddb98).
All Postgres runs use pgvector/pgvector:pg16@sha256:484e8380 (glibc 2.36); a glibc 2.41+ Postgres refuses the shadow seed (fail-closed, master en-us-v1 table).
Every Postgres run used a fresh database. PCE ran alone on a fresh database (logs/batch1/pce.log): 20 pass, 0 fail.

## Gates at dfa5fca286 (logs/batch1-gates2/SUMMARY)
master-preserved, module-size, function-size, raw-sql-ratchet, rust-ci-evidence, store-boundary,
store-boundary-tests, postgres-lanes, tsc and verify: all rc 0 (PART5_RULE409_REACHABLE_PRODUCT=1).
The first gates run at 57fb5a0c09 (logs/batch1-gates) failed 4 gates; fbc95fe852, 9289ad9594,
dfa5fca286 and 3f6c766fee fix them.

## Census at dfa5fca286 (logs/batch1/census2.log)
2808 pass, 5 fail. The 5 are the named reds: remediation-command-resolution, no-valid-until-write,
refresh-barrier-state-audit, schema-error-write-paths, write-attribution-legacy.

## Known base reds, unchanged, Rust env (logs/batch1/basereds.log)
- part7b-7375-t-rust-adapter "readContentReceiptBinding answers the joined row..." (L5 base red)
- migration-host-work-owed "the box ledger shape..." (L5 base red)
- doctor-embedding-backlog "a keyless brain is info even with an old backlog" (red under DATABASE_URL at 30ff4ddb98 too)
- rust-cli-parity.serial: 27 pass / 19 fail, same as 30ff4ddb98 (s3 base red)
- part5-refusal-other "operation-level guards ..." claim-conflict case: owned by 7b (P5-PIN)

## Item logs
l1, l4, l5, init, l3, p9-413, p9-395, s1..s5, rawsql, n193, g23: red, green and revert-red per item.
