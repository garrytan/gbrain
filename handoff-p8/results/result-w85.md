# w85 result: cut 8.5 (trust tiers, beliefs, contradictions, decide store, withdrawals), wind-down

Pushed head: e532d8b916931e9d843ba6582dc8ffd96687a5c9 on origin vorflux/part8-w85 (base vorflux/part8 at 1f952969e2; no merge of part8 done).
check-master-preserved --no-fetch: rc=0 (/var/tmp/p8/logs/w85/cmp.log).
Last gate run: postmerge.sh /var/tmp/p89/logs/w85-trust3/summary.tsv, all 14 rows 0 (tsc 0). Typecheck log: /var/tmp/p8/logs/w85/tsc-trust2.log rc=0.
No cargo fmt/clippy rerun after the Rust commits' last check (mf2-clippy.log rc=0; no Rust change since).

## Commits (local order, all pushed)
1. 1faa709992 prep: mintBeliefLifetime typed call + part8-85 member files
2. ff40b6675a must-fix 2 RED (Rust store unit test)
3. ff25de79b7 must-fix 2 GREEN (donor f483fd8249 fix, hand-applied)
4. a84af1e73a fix-up: WithdrawalMatcher::load as RowFacts field
5. cb9d5f09fe TS pin on PGLite/Postgres (belief-ledger.test.ts one case)
6. 5d42373d79 belief ledger members (engine-members, engine-sql, rust-engine, write-map)
7. 8db9884215 belief ledger callers (append, coverage-report, coverage, history, lifetimes) + raw-SQL baseline decreases + store-boundaries doc totals (8,833 sites)
8. ee772aafc3 belief-ledger parity cases (belief-ledger, collate-belief-cycle-walks trimmed, cycle-reads trimmed, orphan-lifetimes, byte-order.ts) + arms list
9. 54c99e7ad3 trust/withdrawal/write-gate/proposal members (28, members and SQL only; no callers or parity cases yet)
10. e532d8b916 Regenerate generated files (NOT last-only: later work must regenerate again in a new final commit)

## Must-fix 2 (belief history private-event leak after markNeedsRederive)
- Rust red: mf2-red.log (fails at belief_history.rs:641). Green: mf2-green.log (4/4). Revert-red: mf2-revert-red.log (new test fails, 3 others pass). clippy: mf2-clippy.log rc=0; fmt clean.
- TS arms: mf2-red-ts-arms.log: PGLite and Postgres already hide the private event (pass before and after). Rust arm stopped on typed refusals before wiring.
- Post-wiring: mf2-post-wiring-rust-arm.log: the case stops ONLY on markNeedsRederive (7.3 member), so the end-to-end Rust arm is blocked on 7.3. Rust store unit test is the Rust proof (ruling A1).
- All logs in /var/tmp/p8/logs/w85/.

## Done
- Belief group: 12 members, callers, parity: belief-ledger 14 pass PGLite/Postgres, Rust arm 7 equal / 7 typed refusals (members: markNeedsRederive, insertTakePurge, insertFactPurge, listCoveredSources, lockSourceRow). Logs belief-parity1..5.log.
- Trust batch (28 members, commit 9): appendFactForgetReason, bumpWithdrawnPageRevisions, decideWriteGateHold, deleteStaleWriteGateReceipts, expireSupersededFact, restoreSupersededFact, listSegmentedPagesBySlug, listStandingPreferences, queueWithdrawalReview, readFactWithdrawnBacking, readFactWithdrawnRow, readPairFactRow, transitionTrustProposal, updatePendingTrustProposalAfter, listPendingContradictions, readTakeTrustRef, readPageFeedbackWeights.
  Carried 5/6 (10 here): countClaimLiftedRows, countPageTrustTiers, countRowTrustTiers, deleteChunksForPages, deleteStalePageWriteGateReceipts, listFactWithdrawalDates, listTrustColumns, listWithdrawalChunks, pendingTrustProposalsFor, readFactForOwnerAction. (listTrustClaimTargets: declared and wired but stays classified by the existing out-of-scope row in postgres-engine-sql-cases.ts.)
  Carried files: src/core/facts/withdrawal-statements.ts (donor copy, 43 lines), src/core/rust-engine/store-members/remote-floor.ts (written fresh, adapted; fail closed), test/helpers/byte-order.ts, src/core/engine-sql/cycle-reads.ts (trimmed to listOrphanLifetimes).
  remote-floor.ts adaptation: part 8's private-provenance.ts lacks matchFloorRecord/ownerOnlyFormIn, so it serves only the no-caller floor (storeFloorPolicy); labelled-only, owner-read and pending-folder callers refuse with a typed refusal. Donor serves those (belongs to 5.1g).
  Guards fixed in commit 9: canonical-writers.tsv row for trust-withdrawals.ts (donor row, ceiling 2), Rule409 PART8_85_ALLOWED += deleteChunksForPages, listWithdrawalChunks, readBeliefCoverageEvents; coverage.ts FAMILIES trust_85 and trust_85_carried.
- NOT yet verified: the 28 trust members have no parity cases yet, so their Rust arm behaviour is untested; only typecheck and the static guards cover them.

## Stopped on
The trust member batch was finished and committed (green static gates). Nothing is in progress red. Not started: everything under "Remaining order".

## Uncommitted non-green work
None. Working tree clean at e532d8b916.

## Remaining order of work
1. Trust callers and whole files: port-list.py (base ad47a64a50) over trust/*, eligibility/*, facts/withdrawal*, search/feedback-boost.ts; hand-resolve conflicts: napi families/trust_tier_reads.rs, gbrain-store tests/trust_tier_reads.rs, ai/decide/review-lane.ts, facts/forget.ts, trust/page-handlers.ts, test/fact-embedding-withdrawal-antijoin-6960.test.ts. Donor ebf99d9d1a (facts-remember +37, facts-trust-owner test +27). Callers that use the new engine-sql members will lower the raw-SQL baseline.
2. Questions: gen85.ts questions (14 members), question-reads, pinned-questions (carried 5.9 engine-sql/pinned-questions.ts), rust-engine/question-stops.ts plus the rust-engine.ts hook (~line 973), src/core/questions/*, tests.
3. Edge proposals and contradictions: gen85.ts edge (20 members in contradictions-cycle.ts), cycle/edge-contradictions.ts. w82 appends listEvalCandidateQueries at the end of the same file: union at merge.
4. Wake crons, access tokens, getJob: gen85.ts wake (9 members), ops/wakeshift.ts.
5. Rust diffs: trust/tier_reads.rs, valid_time.rs, decide_store/receipts.rs, napi trust_tier_reads.rs, tests; new members listFlaggedPages and listActivationSuppressedPageIds (confirm 7b does not declare them first), writeOrigin on list_version_trust_tiers. Needs flock'd rust:build.
6. Parity tests from the donor for trust-reads, trust-withdrawals, trust-write-gate, trust-proposals, facts-trust-owner, facts-trust, decide-store, edge-proposals-cli, memory-proposal-reads, page-withdrawal-overlay etc.; arms list via addarms.py; coverage.ts --write.
7. Astra P8-G4-5 (shared-skill-member-grants-direct.test.ts: add readOauthRefreshTokenForUpdate to state() and methods; probe m5) and P8-G4-6 (take-vector-search.test.ts: receipt-free baseline fixture, floor/suppressFlagged pinned refusals, 0/3 pin changes once upsertWriteGateReceipt is served; probe m6). Notes: /var/tmp/p8/w85/TODO-astra.md. Neither started; no SHAs.
8. Docs/changelog, purge-plan-sql-pin (leave out behavior-changes.d/search_coverage_exact_capped_count.md; moved to 9.4), baselines (downward only), merge vorflux/part8 (successor), then postmerge, tsc, fmt/clippy, run-sweep, final "Regenerate generated files", source line count.

## Deferred / carried decisions
- Deferred to 7.3: belief-purge-ledger.test.ts (needs persistence/purge-path-members.ts); listWithdrawalSlugs and other 7.3-dependent callers stay at master text; markNeedsRederive blocks the must-fix 2 end-to-end Rust arm.
- Deferred to 5.1a (v353): readLegacyBeliefTombstones and belief/append.ts legacy probes; donor belief-ledger case "pre-v353 fingerprint probe" narrowed to readLegacyClaimFingerprints only.
- Dropped from cycle-reads.test.ts and collate-belief-cycle-walks.test.ts: cycle-window, segmented-writes, listSourceChangedPages, runPhantomRedirectPass cases (5.10 members absent). DECISION (a): carry the 5.10 cycle-window members (readCycleListingInstant, listSourceChangedPagesAfter, listRootPageSlugsAfter) or leave with 5.10? Recommend leave with 5.10.
- Private-provenance adaptation: donor noReaders/callerReference dropped; labelled-only, audience and lineage callers refuse on Rust for the valid-time and belief reads (fail closed).
- listFactWithdrawalDates: donor Postgres wraps in preparationRead; the shared facade uses _part56c85Sql.
- coverage-report.ts: COLLATE "C" on DISTINCT cause->>'purge_request' (sort-text difference from master); orphan/drift/baseline SQL also COLLATE "C".
- Question stack members need donor question-stops.ts (carry as 5.1h).
- Do not copy hub files whole: typed-member-classes.ts, store-members/{facts-trust-owner,trust-proposals,trust-tier-reads,trust-write-gate,withdrawal-commit,withdrawal-pages}.ts, family-tail-sites tests, engine-sql-caller-raw-sql-pins.test.ts. engine-sql/trust-tier-reads.ts is not in the 8.5 list; leave at part 8.

## Waits on 8.2 members (vorflux/part8 merge by successor)
hasHiddenFactCopy, isFactEntityUnbacked, listEvalCandidateQueries, ownerReachesFact, readForgetTarget, readLinkedFactCopies, readRemoteForgetTier: callers (facts/forget.ts, review-lane.ts and others using them) stay at master text until then. Also the engine-surface-coverage failure on listCatalogRelations/readCatalogSchemaVersion is fixed on part8 (2ec10be9e7); it is ignored until the merge. Verify failures owned by 7b are untouched.

## Baseline rows moved
- scripts/engine-raw-sql-baseline.tsv (commit 7): append.ts 6->0, coverage.ts 5->0, history.ts 2->0, lifetimes.ts 6->0, coverage-report.ts 13->9. No change in commit 9 (members only).
- docs/designs/RUST_STORE_CRATE_BOUNDARIES.md totals: 8,814 -> 8,833 sites (belief_history.rs change); no other baselines (body readers, silent catch) moved.
- docs/architecture/canonical-writers.tsv: +1 row (engine-sql/trust-withdrawals.ts ceiling 2).
- test/part5-rule409-surface-absence.test.ts: PART8_85_ALLOWED allowlist now 3 names.
- test/helpers/postgres-engine-sql-cases.ts: new part8_85 rows; the duplicate listTrustClaimTargets row of mine removed in favour of the existing one.

## Source line count
Not computed (cut incomplete).
