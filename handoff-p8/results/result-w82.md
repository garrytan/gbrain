# Result w82 (cut 8.2), wind-down EMBER-p8-handoff-1

Pushed head: 26f599ddb1d12fee2df2eab7e4822889e9b1ea14 on origin vorflux/part8-w82 (no force-push). check-master-preserved: PASS (0/8). Typecheck: 0 errors (/var/tmp/p8/w82/tc6.log). cargo fmt --check 0 and cargo clippy -p gbrain-store -p gbrain-napi --all-targets --locked -D warnings 0 (/var/tmp/p8/logs/w82/fmt.log, clippy.log).

## Commits on 1f952969e2
- ff1eea7c27 members 8.5 needs: readRemoteForgetTier, readForgetTarget, isFactEntityUnbacked, readLinkedFactCopies, hasHiddenFactCopy, ownerReachesFact, listEvalCandidateQueries. LANDED. Note: the Rust wrappers for the remote floor, member-bound owner reach and hasHiddenFactCopy refuse with a typed refusal because the 5.1g code is not on part 8.
- 498dff1b1b RED P8-G3-3 test (test/search/fact-read-capability-refusal.test.ts): /var/tmp/p8/logs/astra/P8-G3-3-red.log (2 fail)
- 6ff3ffbc3c GREEN P8-G3-3 (facts-arm.ts applyFactSourcePages and slot-history.ts slotWindows rethrow capability refusal): P8-G3-3-green.log (4 pass)
- revert-red P8-G3-3: P8-G3-3-revert-red.log (2 fail with the two src files at the red commit's text)
- c0df6898dd RED vector-score-order (Rust unit test in vectors.rs + test/engine-parity/vector-score-order.test.ts): /var/tmp/p8/logs/w82/vec-red.keep.log (cargo FAILED), vso-red.log (addon-base, 2 fail)
- eaebe45f21 GREEN float32 dot product in vectors.rs: vec-green.log (43 pass); vso-green.log on /var/tmp/p8/addon-w82.node: 2 pass, 2 equal to PGLite. The NaN-null read-back (store-members/embeddings.ts cosinesByChunkIds) is in c413fda598, not in the green commit; the parity run needs it.
- revert-red vectors: vec-revert-red.log (cargo FAILED with the red vectors.rs)
- c413fda598 src: members, SQL modules, wrappers, classes, write-map (53 paths)
- 86b1f2d5aa tests: 13 parity files, pins, unit tests, surface/sql-case tables, postgres-unit-arms.txt
- c535ab228d changelog.d entries + internal/docs/plans/rust-keyword-index.md
- 26f599ddb1 Regenerate generated files: coverage.tsv only

Source lines (src/ and rust/crates/*/src): +1705 / -383.

## Rust-arm parity (addon-base.node, /var/tmp/p8/logs/w82/c-all.log)
13 files, rc=0, 80 pass, 0 fail: embedding-catalog, embedding-install, eval-harness-reads, keyword-visibility, recall-members, relational-reads, retrieval-reflex, search-cjk, search-space-separators, segment-regions, slot-ends-refusal, vector-candidate-window, vector-options. vector-score-order on addon-w82.node: 2 pass. Not run: run-sweep.sh sweep, postmerge.sh.

## NOT done (stopped; not green or not run)
- postmerge.sh summary not run: ratchets (raw-SQL, page-body-reader, silent-catch, function-size, module-size) not checked. Baseline rows moved: none edited by me; the new catches in facts-arm.ts/slot-history.ts and slotWindows size are unchecked.
- SQL-text goldens not regenerated (engine-sql-sql-text.test.ts has 3 expected failures: chunks golden, _driver.json, _classification.json; reason: embedding-column.ts config read typed with ORDER BY key COLLATE "C"). bun run regen:all not run.
- engine-surface-coverage.test.ts: only the pre-existing failure (listCatalogRelations, readCatalogSchemaVersion). shadow-follow-producer.test.ts: pre-existing failures from other cuts' members; none of mine in the log.
- test/embedding-recovery.serial.test.ts: one case timed out in a full-file run under heavy load (one stale invocation repairs...), passes alone in 4.3 s.
- Addon lane in rust-addon-required.yml: not needed (facts-slot-history-gbra574 reverted to master).

## Deferred / left out
- 5.1g-dependent: remote-floor, storeOwnerReachPolicy, member-bound owner reach, hasHiddenFactCopy on Rust refuse typed. Left-out tests: rust-owner-read-policy, rust-private-reads-policy, surfaced-reads-sql-pin, unowned-capability-refusal, coverage-capped-count.serial, fact-keys-private-title.
- Left-out parity tests: link-temporal, generation-page-rows-order, hidden-refusals-2, repair-fence-scans, hot-memory-watermark, whoami-embedding-fix, segmented-embedding, embed-stale-facts.
- Reverted to master (src owned by other cuts): rerank-degraded-notice.serial, e2e/readiness-jit-postgres, embedding-readiness, eval-longmemeval-cli-smoke, token-read-shared, advisor-ranking-eval, config-embedding-disabled-planes, embedding-disabled-advice (embeddings enable hint; readiness.ts not in cut; embed.ts fallback hint kept at master), core-memory (+ core-memory.md; core-memory.ts not in cut), doctor-retrieval-reflex, evidence-date-header, facts-slot-history-gbra574, recall-ranked-query-gst4039, search/post-fusion-concurrent-reads.
- Rust: keyword/prefold/tests.rs edit dropped (needs Store::burn_page_id, not in tree). Changelogs dropped for uncarried changes.
- 7.x members not added: readFactWrittenDates, listReadablePageSlugs, countLiveFileBackedPages, listLegacyOriginPairs, listOriginTwinGroups, listWithdrawalSlugs. readSeedTitleSlugs attendanceOrigins refuses on Rust; hasChunkImageVectors always false on Rust. 6.1-owned excludePrivate mention-coverage change in ops/search.ts not carried.
- Text-order differences from master: search/query-cache.ts (outer ORDER BY q.distance, q.id COLLATE "C"), search/read-enrichment.ts alias order, held-embedding.ts (byte compare of source_id), embedding-column.ts (readConfigRows ORDER BY key COLLATE "C").
- Part 9 (9.4) left out: hot-memory-meta suppress/allow cases, refusal-swallow-sites lane-14 migrate-embeddings --status --json cases.
- DECISION (not blocking): keep typed refusals for 5.1g paths and list as deferred.
