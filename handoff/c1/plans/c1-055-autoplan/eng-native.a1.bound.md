INPUT: eng a6f24494b76d2546dd979ce0b48bc86aea05bb0d720b479e9b729a2a2d306911
DRAFT: none

## Review facts and scope challenge
Plan only, no draft code against 16960f75734f24195749ce864f87d55f2884d991. Keep the bounded reader change. A missing test registration would fail the repository suite even if all named cases pass. Require evidence that Rust returned answers, not just a successful test process.

REALITY: premise-table pass Doctor awaits the reader before emitting the check. src/commands/doctor/checks/ops-sections.ts:95
REALITY: already-done pass Rust serves this batch read. src/core/rust-engine/store-members/op-checkpoint.ts:6
REALITY: surface-check finding The new parity file needs a Postgres list entry. test/engine-parity/coverage.test.ts:103
REALITY: binding-decisions pass Keep the original SQL and bindings. src/core/persistence/soak-counters.ts:90
REALITY: numbers pass Seven UTC days by default. src/core/persistence/soak-counters.ts:24
REALITY: deferred-asks pass Other doctor entries remain separate. /code/.plans/c1-055-autoplan/plan-active.md:22
REALITY: pr-count pass No PR. /code/.plans/c1-055-autoplan/plan-active.md:17
REALITY: transaction-semantics pass One native batch uses the same read handle for all keys. rust/crates/gbrain-store/src/persistence/op_checkpoint.rs:202
REALITY: units pass Each step subtracts one UTC day in milliseconds. src/core/persistence/soak-counters.ts:89
REALITY: perf-table pass Work follows requested dates, not database size. rust/crates/gbrain-store/src/persistence/op_checkpoint.rs:210

Manual source receipts only. The review-voice trailer restricts helper execution; no automated PLAN_REALITY verdict.

## Architecture, existing parts and dream state delta
Doctor → readSoakCounters → Rust batch or unchanged SQL → counts rows → shared totals and sorted days → informational check.

No new boundary. Reject moving both engines to the typed method: its SQL alias differs at src/core/engine-sql/op-checkpoint.ts:47. Reject a new member because the existing one already has admission at src/core/rust-engine/member-access.ts:398. No new moving parts. No diagram change needed outside this review. No LLM step. Outside terms, licences or rights: none found. No new authority, external send or input surface. No UI or DX work.

## Code quality, error and failure modes
Keep Exec unchanged for writers. Use a reader-specific type and Rust discriminator. Both SQL engines also expose the method. The native result already contains first elements, not parent arrays. Missing keys contribute no rows; an existing empty array yields null (rust/crates/gbrain-store/src/persistence/op_checkpoint.rs:215). Preserve the null failure at src/core/persistence/soak-counters.ts:93. Never catch a read failure as zero. Keep the stored day, numeric coercion and sort. This restores reads only. The best-effort writer can still lose events on Rust (src/core/persistence/soak-counters.ts:42). Empty totals cannot prove no intervention occurred.

## Test plan and findings
F1 High. Step 1 omits the required sorted test/postgres-unit-arms.txt entry. The coverage check enumerates every parity file independently of named runs. Register the file with parityArms(testBackends()) and check coverage.test.ts. Refresh coverage.tsv if declarations change counts.

F2 Medium. A recognized terminal refusal can count as stopped rather than failed (test/engine-parity/harness.ts:551). A generic rejection assertion for null could also accept the original refusal. Follow test/engine-parity/c1-carry-trust-reads.test.ts:127. Require actual comparisons and zero refused or diverged cases. Declare only methods called on every arm; check backend-specific routes separately. Pin the null TypeError, not any error.

Use fixed UTC dates and typed seeds. Include today, the oldest included day, the preceding day and a different operation. Check both nonzero categories, missing days, empty results and malformed values without masks. Assert the exact SQL and parameter list on SQL engines and one exact batch with no SQL on Rust. On each planned configuration require RED and plain REVERT-RED from the Rust reader, not setup or method accounting. Restore the GREEN tree.

## Performance and final decisions
At ten times the calls, expect ten times the batches, not a scan. Keep one batch per read. No benchmark claim.

F3 Low. The implementation section starts with a list. The ELI5 sits outside the hashed input. Open the section with this thesis: Doctor uses SQL to read counters, which Rust refuses. Use the existing Rust checkpoint reader instead. Wrap its results for the existing calculation. This removes the Rust SQL dependency without adding storage or changing SQL engines.

NOT in scope: writers, rust/, member-access.ts, other checks, score or exit policy changes, PR or merge. No expansion or unresolved owner decision. The other failures need separate consideration, not duplicate approval. One worktree suffices. The conditional census is not a delivery gate receipt. No implementation, tests, push or pregate here.

## Completion summary and handoff
Review log: eng-native | Capy review-voice | OpenAI GPT, exact variant unavailable | no verified cross-family coverage | one High, one Medium, one Low | spend unknown. Return this report to the existing autoplan run only. Key lesson: require both test registration and completed Rust comparisons.

```gstack-findings
{"id":"F1","severity":"High","title":"The new parity file lacks its required Postgres registration","file":"test/engine-parity/coverage.test.ts","line":103,"fix":"Include parityArms(testBackends()) and the byte-sorted test/postgres-unit-arms.txt row. Check coverage.test.ts and refresh changed coverage counts."}
{"id":"F2","severity":"Medium","title":"A stopped Rust case can look like a passing test","file":"test/engine-parity/harness.ts","line":551,"fix":"Require completed Rust comparisons with zero refusals or divergences. Assert TypeError specifically for null and verify the actual Rust refusal on both red runs."}
{"id":"F3","severity":"Low","title":"The implementation section lacks its plain-English thesis","file":"plan-active.md","line":19,"fix":"Open with the problem, existing batch reader, shared calculation and removal of the Rust SQL dependency in three to five sentences."}
```
