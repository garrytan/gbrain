# Rust source comparison

Head: afef18111944271f02d48889defca9f6852be446

Requested literal command:
```
git diff --stat c1243c6e63 HEAD -- rust/crates/*/src

```

This is not empty because the cut retains newer master changes. No Rust crate source changed in the boundary exception commit.

## Differences from the previous A1 source

- `rust/crates/gbrain-napi/src/families/embedding_catalog.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-napi/src/families/facts_conversation.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-napi/src/families/facts_trust.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-napi/src/families/journal.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-napi/src/families/tail_reads.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-napi/src/families/trust_tier_reads.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/cli_reads/doctor_search.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/eval_capture/decide_store/receipts.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/facts.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/facts/conversation.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/facts/conversation_reads.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/facts/doctor.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/facts/embed_backfill.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/facts/quote.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/keyword/prefold/tests.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/link_queries.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/page_body.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/page_mutation_reads.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/pages.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/repair_scans.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/seed/history/tests.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/seed/privacy/tests.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/tail_reads.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/timeline.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/trust/fingerprint.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/trust/tier_reads.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/trust/valid_time.rs`: byte-identical to master baseline.
- `rust/crates/gbrain-store/src/vectors.rs`: byte-identical to master baseline.

`journal.rs` differs from previous A1 because the cut retains master changes. The A1 added/removed lines are identical. Other A1 crate source files are byte-identical to c1243c6e63.

## Other A1 differences

- `rust/scripts/store-boundaries/allowlist.tsv`: master list plus approved +1/-2 exception.
- `rust/scripts/store-boundaries/baseline.tsv`: approved +1/-2 exception.
- `rust/scripts/check-store-boundaries.mjs`: cap 685 -> 684 only.
- `docs/designs/RUST_STORE_CRATE_BOUNDARIES.md`: approved pair inventory, totals and ratchet sentence.
- `test/rust-engine-store-boundaries.test.ts`: count and digest pins.
- `changelog.d/vorflux-managed-a1-master.md`: Rust-half release note.
- A1 `rust/docs/store/persistence.md` and `swap-fence.md`: byte-identical to c1243c6e63.
