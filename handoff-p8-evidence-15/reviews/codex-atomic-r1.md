## TL;DR

**No blockers found.** The change correctly restores per-batch commit behavior for unbound Rust writes while preserving the existing bound transaction behavior. OCC retries, live-sequence uniqueness, and validation ordering look correct.

The main caveat is a **pre-existing difference from PostgreSQL when a caller catches a transaction error**. The new Rust test explicitly preserves that difference. There are also some documentation and test-coverage qualifications.

## Findings

### Should fix — Document the caught-error transaction divergence

**Evidence:** `rust/crates/gbrain-store/src/lib.rs:1201–1209,1261–1272`, `rust/crates/gbrain-store/src/page_body.rs:1317–1330`, `rust/crates/gbrain-store/tests/page_body.rs:229–257`, `rust/docs/store/page_body.md:285–287`.

A bound Rust write runs through `tx.statement`. A refusal discards that statement's changes, leaving the enclosing transaction usable.

PostgreSQL ordinarily marks the enclosing transaction aborted after a statement error. Catching the error in application code does not restore its usability without a savepoint rollback.

The new Rust integration test actually demonstrates this distinction:

- It catches the NUL refusal.
- It successfully reads through the same transaction.
- It commits the preceding setup writes.
- It subsequently stages rows using that committed setup.

This behavior existed before the patch. The new implementation preserves it correctly, but the documentation should explicitly distinguish Rust statement rollback from PostgreSQL transaction abortion. The new test should also identify this as an intentional existing divergence.

I would keep any change to transaction-wide error handling separate from this patch.

### Should fix — Qualify the claimed production caller coverage

**Evidence:** `test/engine-parity/segmented-body.test.ts:793–803`, `src/core/page-body/ingest.ts:116–120,231–232,327–334`, `src/core/page-body/limits.ts:71–73`, `src/core/sql-engine-kind.ts:22–24`, `src/core/page-body/splice.ts:152–155,222–224,377`.

The parity test's caller map accurately describes the transaction structure, but it overstates what these tests establish about actual Rust production flows.

In particular, `prepareSegmentedBody` calls `stageBatchBytes(engine.kind)` before staging manifests. That helper explicitly refuses a Rust engine through `sqlEngineKind`. The splice path also uses raw SQL before reaching manifest staging.

The effective caller analysis is:

| Caller | Transaction behavior | Effect of this patch |
|---|---|---|
| `segmented-apply.ts:173` | Publication transaction | Unchanged |
| `segment-rewrite.ts:240` | Rewrite transaction | Unchanged |
| `ingest.ts:334` | Managed transaction or direct engine | Unbound semantics change if reachable, but current Rust staging hits the capability guard first |
| `splice.ts:377` | Managed transaction or direct engine | Same distinction, with earlier raw-SQL dependency |
| Rust engine's direct `stageManifestRows` member | Depends on supplied engine | Directly observable change |

`segmentWriteScope` correctly wraps managed writes in `engine.transaction` plus `withCoordinatedWrite`. Unmanaged writes use the supplied engine directly, which could itself already be transaction-bound.

For reachable unmanaged staging flows, a failed multi-batch call can now leave staged rows awaiting cleanup. Ingest and splice already attempt to mark failed staging aborted (`ingest.ts:216–217`, `splice.ts:412–413`). These are staging rows, so their presence alone does not publish a partial generation.

I would describe the parity cases as exercising the corresponding transaction shapes and avoid implying end-to-end Rust caller coverage.

### Nit — The bound integration test's second refusal hits an earlier duplicate key

**Evidence:** `rust/crates/gbrain-store/tests/page_body.rs:242–257`, `rust/crates/gbrain-store/src/page_body.rs:2439–2446`.

After successfully inserting the 501 clean rows, the test retries the original rows containing the final NUL.

The first batch already contains occupied primary keys. Consequently, the retry fails in batch one before reaching the NUL in batch two. The assertion only checks `is_err()`.

This still verifies that a refused statement preserves previous successful work. It does not independently verify a later-batch refusal after an earlier successful statement in the same transaction.

Use distinct occurrence IDs for the retry and assert the precise NUL error if that stronger scenario is intended. The first half of the test already covers the essential bound rollback behavior.

### Nit — Byte-boundary behavior remains untested by the new cases

**Evidence:** `rust/crates/gbrain-store/src/page_body.rs:2301–2303,2379–2395`, `src/core/batch-rows.ts:215–230`, `test/engine-parity/segmented-body.test.ts:775–789`.

The new cases all trigger the 500-row boundary. The implementation also splits at the JSON byte limit, which now determines durable commit boundaries.

The existing batching logic is unchanged and structurally matches the SQL batching algorithm. Nevertheless, a byte-triggered refusal case would protect against future serialization-size discrepancies that could change the committed prefix.

## Correctness and concurrency assessment

| Concern | Assessment |
|---|---|
| Unbound commits | **Correct.** Each batch receives its own `self.write`, matching SQL's individual INSERT statements. |
| OCC retries | **Correct.** The fresh `HashMap::new()` is constructed inside the retryable closure. A retry rebuilds validation state without replaying previously committed batches. |
| Bound writes | **Correct relative to previous Rust behavior.** One statement contains every batch, with one shared live-sequence map. |
| Live-sequence uniqueness | **Correct.** Unbound batches reload committed live rows. Bound batches retain accumulated sequences. The new duplicate-sequence integration case exercises this. |
| Validation order | **Preserved.** Each batch checks for NUL, prepares all rows, then inserts. A failure in an earlier batch precedes a NUL in a later batch. |
| Concurrent writers | **Expected semantic change.** Another writer can commit between unbound batches. Subsequent batches operate against newly committed state. |
| Concurrent readers | **Expected semantic change.** Readers can observe a committed prefix outside an enclosing transaction, consistent with master. |

Relevant implementation evidence is in `rust/crates/gbrain-store/src/page_body.rs:1320–1336,2397–2468` and `rust/crates/gbrain-store/src/lib.rs:1274–1316`.

Concurrent conflict execution and performance under contention are **unverified**. In particular, direct live-row insertion now rescans existing manifest rows once per batch instead of once per call. Staged rows bypass that live-sequence scan.

## Do the tests prove the fix?

| Test | Would fail before the fix? | What it establishes |
|---|---|---|
| Unbound NUL parity | Yes | Earlier 500 rows survive refusal |
| Rust unbound NUL integration | Yes | Exact retained sequence set |
| Rust cross-batch duplicate live sequence | Yes, on retained rows | Uniqueness enforcement and committed prefix |
| Rust bound refusal | No | Existing statement-level rollback remains intact |
| Publication transaction parity | No | Propagated refusal rolls back shell and rows |
| Rewrite transaction parity | No | Propagated refusal rolls back a prior successful statement and subsequent staging |
| Coordinated-write parity | No | Propagated refusal rolls back staged rows on participating backends |

The outer-transaction cases correctly pin all-or-nothing behavior when the error escapes the transaction callback. They would also pass with separate bound statements if the enclosing transaction rolled back. The direct Rust bound test provides the additional protection against accidentally changing statement-level atomicity.

Actual backend execution, including participation in the capability-gated coordinated-write case, is **unverified**. This was a read-only static review of the supplied diff and surrounding code. The local GBrain lookup was unavailable because of an existing PGLite lock. I left it untouched.

## Risk score

**3/10 — Low.** The implementation is narrowly scoped and preserves bound behavior, with the primary residual risks being concurrent interleaving, byte-boundary parity, and an existing caught-error transaction divergence.