# C1 carry r13 rotation notes (2026-12-14 ~12:00 PST)

r13 replaced r12. Brief: 14445 (base r14 on 14445 plus these deltas). Gates, Rule409 commands and standing rules are unchanged from c1-r12-rotation.md; read that file too.

## Heads at rotation (origin)
- vorflux/c1-carry = 3151f916ec
  - 6271f53624 0d8 CONNECTOR STOPPED (ACCEPTED EMBER-c1-118)
  - 745db30f87 0d8b SOURCE-ROUTING 1/2 (id order, EMBER-c1-119 A)
  - 3151f916ec 0d8b 2/2: silent-read-catches row 263 deleted (stale-row tightening after the first push; second commit because force-push is forbidden)
  - DONE 0d8b sent 2026-12-14 ~11:58 PST; not yet ruled.
- vorflux/c1-carry-handoff = this commit (PR-body notes through 3151f916ec; no changelog.d fragment on carry, each note's quoted first line is the changelog line)
- vorflux/c1-lw1-red = 318dc7b39f; read only: journal c39253433c, queue 3410366f79, rust-engine/main 31dafce26a, master 6ab57ff035, PR 11810 92ae9966ba, PR 11510 78a746ea39, PR 11505 b6d99c1230 (do not touch).

## Rulings
- Latest EMBER-c1-119. Next number EMBER-c1-120.
- 116: A parity case (numeric 1.0, 1e2, large int; U+0130, U+212A) on 4 arms; equal closes, diverge GO rust fix <=~40 lines identity_auto.rs with new addon sha256, >40 DECISION. B parity case (stale revision + bad decided_at -> {stale:true}, nothing written) is a known red until INIT (part 8 PR 11810). 0d9 and 0d10 text below. INIT merge takes part 8 setup-migrations.ts + apply-migrations path; E after INIT: init --rust then apply-migrations, no partial 0.53.0 rows. backup/coverage.ts:158 sized at 0e. owner_host_stale is journal-owned.
- 118: 0d8 accepted. LIMIT 3 (archived NULL) dropped (sources.archived BOOLEAN NOT NULL). LIMIT 1 line owed at 0d8b DONE (sent: unmanaged init --rust refuses connector sources loudly at sources-ops.ts:692/:728; unmanaged PGLite never writes last_failure, connector-sync.ts:345). OWNERSHIP SPLIT (journal EMBER-journal-4-56/56a): carry does NOT edit private-provenance.ts:562, facts-trust.ts:18, store-members/pool-pairs.ts:18-19, held-reads.ts readHeldPageRows :82 / readHeldHitRows :201. 1e SLOT-POOL moves to the journal lane (carry may probe and report callers, no commit). Item 3 drops held-reads.ts:82, keeps mirror-read-only.ts:61, writeback-audience bindings read, sources-add-next.ts:30, projection.ts:235. Carry still owns readPageTrustRows (15be033add for get), withdrawal.ts:222, projection.ts:235, mcp-usage.ts:138. Tell Ember when 0d9, 0d10 and 3/3b/3c/3d land.
- 119: 0d8b A approved (id order) with 5 conditions, all met in the DONE.

## Open order
0d9 SOURCES-REMOVE, 0d10 FACTS-ADMISSION, A, B, 0c, 0e, D 0.22.4, 3 (minus held-reads.ts:82), 3b, 3c (+b), 3d, 4c(a), 4b, 5, 6, INIT merge on relay (H1-25 option A + setup-migrations.ts), E re-check.
- 0d9: port source-delete.ts:58 deleteSourceRow (executeRaw CTE) to typed deleteSourceRecord (store-members/cli-sources.ts:59; engine-sql/sources.ts:477). Red first, pin SQL byte-identical (check sqlFragment repeated-bind rendering). engine-sql deleteSourceRecord already calls scrubCapturedSource + second scrub; rust-engine/main deleteSourceRow calls it again (avoid double scrub). Rust store member returns stranded: 0 always; check how Rust reports stranded pages. test/engine-parity/c1-owner-only-links.test.ts is NOT on carry (told Ember). GO <=~150.
- 0d10: read-only first: import with extraction default on init --rust brain; trace engine-sql/jobs.ts admitJobInTransaction :271, coalesceOnIdempotencyKey :108-109, fallback :276-277. GO TS-only <=~100 else DECISION.
- Owed before the C1 PR: readPageTrustRows 15be033add; combined-chain put 2 storage_error check; whoami x8; carry+journal trial run with verb tally (readSegmentedEmbedPage); plugin bundle at final head; Bun 1.4.4 side-by-side (only 1.4.5 run so far).

## Last gate state (3151f916ec)
- Census 2808/5, known 5: no-valid-until-write, refresh-barrier-state-audit, remediation-command-resolution, schema-error-write-paths, write-attribution-legacy.
- Known gate 3 (0e): silent-read-catches 3 (sweep.ts runMaintenanceSweep, sync-anchor.ts ownsSourceSyncAnchor, sourceCommitAnchorAllowed), engine-sql-dynamic 3, page-body-readers 5.
- Rule409: surface-absence 2/0; reachable-guards 2/0 on pg17 and pg16.
- Addon sha256 76f8fcc278c0...aae93 built from f8d85207a6. Plugin 3 files, 667923 bytes. adapter-digests.generated.ts 479 lines. coverage.tsv 2047 lines.
- Next Rust doctor refusals: routing-federation.ts:189 (oauth_confidential_client_health), :257 (oauth_client_scope_health), core-health.ts:604 (source_config_shape).

## Machine
pg17 :55432, pg16 :55433 (-k /var/tmp, db gbrain_test, GBRAIN_TEST_ALLOW_DATABASE_URL=1). Arm runner /var/tmp/c1/arm.sh <pglite|pg17|pg16|rust> <out> <files>. Gates /var/tmp/c1/gates.sh. Census `env -u DATABASE_URL -u GBRAIN_DATABASE_URL bash scripts/ci-census-tests.sh --run`. Never run two arms at once or arms during census. Coverage tool needs inline `methods: [...]` in parityTest. Check gates before push. DONE messages <=4000 chars.
