# Managed failback fix round

## Scope and heads

Baseline: `09edf71ae46e049852994643a9db539c1d83ee54`.
Fixes: `b116948417` and `ed4145e79c`. Guide: `c473474e7f`.
Regression commits: `87b7487cac`, `2ab826b67e`.
The regressions precede the fixes. The findings share two test commits and one main fix commit, rather than one commit pair per finding. This is a commit-granularity deviation, not a claim of separate proof for every finding.

No migration, trigger change, unmanaged copyBack error change, PR operation, merge, rebase, force push, or trunk push occurred.

## Fixes

| Finding | Regression evidence | Fix |
|---|---|---|
| C1/N1 | Delete the last exported marker before verification; compare the primary even for an empty export | Build the catalog shape and scan the primary |
| C2/N7 | Queued effects without recovery and active refreshes refuse | Check states inside the bounded export scan |
| C3 | Create a private page before a public page, then copy in slug order | Rekey sync holds and provenance by source and slug; drop deleted-page provenance |
| C4/N2 | A terminal request refers to a completed refresh | Copy refreshes before requests; delete in reverse |
| C5 | A skill request survives an owner-epoch advance | Register protocol 2 at the active worktree's current owner and epoch before inserting history |
| C6/N5 | Added and deleted Rust pages produce correct plan loss counts | Use live Rust page refs for plan markers; use primary ids only during the copy |
| C7 | Paused managed mode with a source claim cannot bypass the gate | Check record.managed, primary claims, and an exported Rust binding |
| C8/N6 | A last read failure or typed refusal restores Rust and records the stop | Catch both reads and managed verification; persist copied plus error |
| C9 | Serial-file and addon census checks | Add six serial rows, six addon lanes and weights, inline addon guards, and workflow filters |
| N3 | Session time zone and DateStyle cannot change the identity timestamp | Format UTC microseconds in SQL |
| N4 | A non-owner NOBYPASSRLS role cannot silently omit a marker | Disable row security in primary read and write transactions |
| N8 | A disabled switch refuses before reading content | Run the managed gate before readDiff |
| C10/N10 | CLI rerun, wrong plan hash, route override, and Postgres identity | Route stranded CLI runs directly to recovery; check route, expected hash, and available brain key |
| C11/N9 | Effects/topology incarnations; required jsonb JSON null | Check all sourced relations in the bounded scan; add JsonRequired export kind |
| N11/C12 | Named small safety edges | Bound array parsing; refuse a missing host id; preserve mismatch reason; encode keys with JSON |

## Red-first qualifications

The first PG red run was invalid because the restarted test container lacked `gbrain_test`. The database and vector extension were recreated before the valid PG run.

The initial N4 test passed on the baseline for the wrong reason: unrelated default policies hid the graduation row. The corrected test disables unrelated RLS, enables one marker policy, and requires a row-security refusal. On the baseline it instead reaches a later owner-only sequence operation while the record is switched; on the fix it refuses at the policy and keeps Rust authority. This is not evidence that the baseline completed failback.

The JSON-null Rust test fails on the baseline at `persistence_local_writers.grant_ceiling`: actual None, expected Some("null"). All nine export tests pass after the fix.

The added nullable-cutoff test exposed a second verification mismatch after the precondition passed. The follow-up uses the same nullable-cutoff rule for final verification. The test passes on PGLite and Postgres. It does not write a synthetic cutoff to the primary.

## Explicit implementation choices and limits

- C5 uses protocol registration, not a migration or a trigger change. A carried skill request whose worktree is not active refuses before copying.
- C7 adds `FailbackCliDeps.managedExport` for stand-in test engines. Production uses the real native export and fails closed if that export is unavailable.
- A stranded writer refusal does not change authority while another writer exists. Route, plan-hash, and read failures return authority to Rust.
- The real Rust serial test now admits a request through the Rust journal, then cancels it through the public control API. The copy preserves that terminal request and remaps its page id. This is not a committed-request/effect publication test.
- Nullable jsonb SQL NULL and JSON null remain indistinguishable on export. Required jsonb columns preserve JSON null.
- A trigger disabled and enabled inside one owner transaction remains undetectable.
- Failback does not fence Rust during the copy. Late changes must fail verification.
- New lane weights are provisional, not measured macOS timings.
- No review was requested here. The parent owns the second targeted review round.
- A2 stays on its existing branch. After the A1 Rust half lands, its master route is a clean re-cut by merge, never rebase.

## A1 cross-check

At `afef181119`, N3, N4, C9, and C11 have no live hit. A1's TypeScript carry half is absent there. Its Rust-only test needs no addon and has workflow coverage. Its serial manifest test passes 11/0. Inbound nullable JSON conflation does not lose the raw-text carry digest and there is no outbound export at that head. The five serial-file gaps belong to the later TypeScript slice; A2's CI wiring now covers them on its current lineage. No A1 source file changed.

## Validation

The full Rust workspace test run passes: 3,510 passed, 0 failed, 24 ignored. The real native journal scenario passes with the rebuilt addon (1 passed, 0 failed). The full edge file passes on both engines, including the restricted PG role (35 passed, 0 failed). Serial manifest plus workflow tests pass (31 passed, 0 failed); addon census passes. Full targeted local lane: 68 files, 1,290 passed, 0 failed, 35 skipped. Full targeted Postgres lane: 16 files, 383 passed, 0 failed, 0 skipped. Per-file results are in local-results.tsv and pg-results.tsv. An earlier verification run failed only because the new PG edge file was not in `test/postgres-unit-arms.txt`; the follow-up adds it. The corrected verify run reports 111 pass, 0 fail, 1 explicit skip (`check:moved-skills`, no destination configured).

The rebuilt addon SHA-256 is `3e11b3266d3b7db45d5f6b86a1a27d3674705f8d4269c7f200fc645f196366d3`.
