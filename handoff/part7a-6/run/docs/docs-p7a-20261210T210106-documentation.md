**Status:** blocked. Four authored docs were fixed in place. `docs/architecture/system-of-record.md` needs a parent decision because its per-entry prose was removed.

**Scope:** 218 files changed between base `db519b4c18767f7a13cef8d53a1fcde55992f021` and head `7c6f59f5616c1bc3ecbe92e41f83c06e51dd3274` on `vorflux/part7a-wip`, mostly `src`, `test` and `rust`. Seven doc paths changed plus the `changelog.d` fragment. Edit mode, factual fixes only. No tests, Postgres, generators or Git writes were run. The `SESSION_KIND: spawned` echo was printed by gstack-skill-start.

**Per-file doc health:**
- `docs/architecture/system-of-record.md`: blocked, not edited. Commit `5e8791677f` stripped the explanation prose from about 97 retained `write-attribution-covered` entries, which now read only path and count. Base and origin/master keep the prose, and the test needs only the path-and-count regex. Decision needed: restore the prose for retained entries, adjusting the changed ones, or accept path-and-count only.
- `docs/designs/RUST_STORE_CRATE_BOUNDARIES.md`: updated. Six `cli_reads` appendix rows were overcounted by 1 (pages 273, access_rules 5, link_queries 6, links 30, chunks 40, facts 126). The section 4.1 pair count is 298, split-order step 3 is 50 and step 5 is 21, and 18 table rows had spacing fixed. Checked against `check-store-boundaries.mjs --edges` (683 pairs, 8,759 sites). The curated Imported items columns were not machine-verifiable and were left as they were.
- `rust/docs/store/chronicle-reads.md`: updated. The `done` semantics now describe the newer-generation rule: a later extracted row or completed retirement at another content hash supersedes the row.
- `rust/docs/store/facts.md`: updated. Added the `F 0x12 id` fact write-token row; 0x13 is now the next free byte.
- `rust/docs/store/keyspaces.md`: updated. `F` facts is now listed as a kind-bearing tag, matching `FACT_KINDS`.
- `docs/architecture/canonical-writers.tsv`: current. New rows' files and cited commit `17838ef5cb` exist, and the replayed counts are within their ceilings.
- `internal/docs/designs/RUST_ENGINE_INTERFACES.md`: current. Telemetry key tags 0x12, 0x13 and 0x14 match `keys.rs`.
- `internal/docs/designs/rust-engine/status.md`: current. Generated; `build-rust-engine-status.ts --check` printed up to date. Not regenerated.
- `rust/docs/store/chronicle-ledger.md`, `rust/docs/store/embed-stale-work.md`: reviewed, current for what they cover.
- `changelog.d/vorflux-part7a-wip.md`: not editable and parent-owned. The claim "54 more storage requests" is not reproducible from the status deltas (+82 served members, +27 store-served, +55 lifecycle). "About three quarters" matches 74.9%.
- README: untouched, so the quality check was skipped.

**Decisions:** the 54 figure in the changelog fragment. The part7-facts ceiling of 25 versus the replayed count of 23 is a ceiling, not an error. Duplicate `F 0x0C` rows in `rust/docs/store/facts.md` predate this branch and were left. The generated `status.md` lifecycle jump from 6 to 61 is generator output.

**Coverage debt:** `rust/docs/store` has no page for the fact-embedding backfill (`embed_backfill.rs`: census, stale batch and install members) or `facts/part7_repair33.rs`. The coverage map lacks reference-level entries for `installFactEmbeddings`, `listStaleFactEmbeddingBatch`, `part7_repair33`, the `FACT_KINDS` keyspace and the new typed engine members for part7-facts, Track 2 repair and chronicle ledger and reads. Suggest /document-generate.

**Diagram drift:** none. No ASCII or Mermaid entities changed, and the Mermaid dependency graph in the boundaries doc is still valid.