# 7375 handoff (rotation)
Head: 1d92ae34d0 on vorflux/part7b-7375 (base 1b801f80ef). Nothing pushed.

## Committed
cc39d8d5a4 failed-writes members; b2540b81a1 segmented-mirror/frontmatter/attribution-backfill; 1d92ae34d0 purge-mirror members (13) + group r adapters.
Earlier: groups p/s/f/t, listSourceIncarnations, core.ts members (a4ec9f8a48).

## Uncommitted (git status), left as is, NOT committed because the gate had failures
 M internal/docs/designs/rust-engine/status.md
 M scripts/check-engine-sql-dynamic.ts
 M scripts/engine-raw-sql-baseline.tsv
 M src/core/engine-sql/part7b-7375-p.ts
 M src/core/engine-sql/part7b-7375-r.ts
 M src/shadow/adapter-digests.generated.ts
 M test/engine-parity/coverage.tsv
 M test/fixtures/goldens/exports/runtime.json
 M test/fixtures/goldens/exports/types.json
 M test/fixtures/goldens/sql-text/_classification.json
 M test/part7b-7375-r-master-sql-pin.test.ts
Contents: (a) engine-sql/part7b-7375-r.ts: purge-mirror reads rebuilt with sqlFragment (fixes 3 check:engine-sql-dynamic violations from the head commit; pins 9 pass, dynamic ok at 01:58); (b) engine-sql/part7b-7375-p.ts: WITHDRAWN/NOT_WITHDRAWN renamed P7B_*_SQL; scripts/check-engine-sql-dynamic.ts: the notWithdrawnFactSql/isWithdrawnFactSql VETTED_BUILDERS entries removed, replaced by two CONSTANT_ALLOWLIST module constants; (c) regenerated goldens, coverage.tsv, adapter digests, status.md, ratchet baseline prune.

## Gate at head + working tree (gate.sh, killed during the callers batch)
exit 0: typecheck (run at 01:52, BEFORE the (a)/(b) edits: unverified for them), regen, coverage --write, check:regen-all, ratchet prune, check:engine-sql-dynamic, module-size, function-size, postgres-lanes, orphans, parity files p/s/f/t/r on PGLite+Postgres and on Rust (r: 13 pass, 3 equal, 10 typed refusals), pins.
Callers batch (53 of 351 files run, killed): 3 failures not yet diagnosed: test/append-page-operation-lists.test.ts (1 fail), test/attribution-backfill-history.test.ts (1 fail), test/rust-owner-ipc-confirming-reads.test.ts (2 fail; likely the 13 purge-mirror members missing from confirming-reads/member-access lists). Registry batch finished; its pass/fail lines are in g-registry.log (not read).
Unverified: callers batch beyond 53 files; typecheck after edits; all counts after the uncommitted edits.

## Open items
1. Ruling (1) NOT done: Rust arm still 10 of 13 cases end on a typed refusal (purge-mirror group); the 9 failed-writes and 5 attribution members also refuse. No adapter or strict case written. Reasons and master refusal points are in handoffs.txt (beliefs-replay-purges.ts:23 postgres-only; snapshot.ts:271 PGLite restore; failed-writes.ts:176/:95; attribution-backfill.ts:39). Needs natives test-first plus a fresh addon (cargo target /var/tmp/p7b/target-7.35, empty; no cargo run this round).
2. Per-site hand-off list: written to /var/tmp/p7b/logs-7375/handoffs.txt (67 sites: file:line, R/W, owner, disposition) and D1 table /var/tmp/p7b/logs-7375/D1.txt (0 of 67 sites are inside this area's diff hunks). R/W was inferred from the SQL text, not hand-checked.
3. Vetted builders (8): GUARD_REFUSAL_SQL, DRIFT_REFUSAL_SQL (constant predicate over a caller alias), supersessionSql, supersessionOrderSql (constant over two aliases and the constant PAGE_REMOVAL_OPERATIONS), syncDeleteOrigin (constant predicate over a page alias), factFingerprintsLateralSql (constant LATERAL over two aliases): none takes a caller value; master at 509054b0be vets four builders of this kind (holdingSlugSql, ownedMemorySubjectSql, withdrawalCoversFactSql, quarantinedProvenanceFilterFragment) but none of these six. notWithdrawnFactSql/isWithdrawnFactSql take caller subject SQL, so I replaced their vetting with the two module constants (uncommitted, item (b)). The one-line-each report to the lead is not sent.
4. Un-export proofs: done for readLivePageRevisionText and listAdmittedRequestIds (r adapter file, red then restored); the purge-mirror file has no adapter (all refuse), so no proof applies; remaining new group r adapters not proven.
5. Not produced: numstat split vs 1b801f80ef.

## Next steps
a) bun run typecheck under flock; fix any error from (a)/(b). b) bun test the 3 failing files one at a time, fix test-first; add the 13 purge-mirror, 9 failed-writes and 5 attribution members to the confirming-reads/member-access lists via reg.py if that is the cause. c) rerun regen:all --goldens, coverage.ts --write, check:regen-all, prune, check:engine-sql-dynamic; commit. d) run the callers batch (callers-all.txt) via run-batch.sh. e) Rust adapters/natives for ruling (1). f) numstat, un-export proofs, final report.
