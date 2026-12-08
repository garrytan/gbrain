OVERALL STATUS: PARTIAL
BLOCKED REASON: A required specialist review found a new MUST defect: JSON-null carry receipt outcome is collapsed during topology persistence. The user-directed stop condition prohibited additional heavy parity lanes and guards.

### Change Classification
- Has UI changes: NO
- Has mobile app changes: NO
- UI testing required: NO
- Mobile testing required: NO
- Higher-level testing required: YES
- Change scope: BROAD
- Change depth: FULL-FEATURE

### Stop condition and issue reported
A required whole-cut specialist reported a MUST issue in the target commit: topology JSON-null outcome collapse (`carry/rows.rs:589` to `topology_store.rs:1301`) can lose a completion receipt. No fix was authorized. This stopped further test execution before the requested four complete parity lanes and all guard commands could run.

### Command-selection and baseline comparability
- Approved ruling base: `d1bda93ee757167bd4778817ed73343e6b506b65`.
- The PGLite comparison lane actually used `c17c86a8935679b948c80dd3ba019f14bda0069e`, the pre-fix parent of target `7d2d7faf3480eeec12a048f3be97cbe9c6a752aa`. It must be read as a pre-fix-parent comparison, not as a run against the approved ruling base or a master baseline.
- Recovered historical selection command: `ls test/engine-swap-*.test.ts test/upgrade-post-swap-imports.test.ts test/rust-engine-*.test.ts test/shadow-*.test.ts test/rust-cli-*.test.ts` plus all `test/engine-parity/*.test.ts`.
- Current checkout resolves this selection to **116 non-Rust files** and **66 engine-parity files**. Prior transcript evidence described 100 non-Rust files plus 66 engine-parity files. The current non-Rust selection is therefore not demonstrably identical to baseline 3216 or 3245; results below are current-scope only.
- Both requested Rust lanes would use the exact 66-engine-parity-file scope, but were not started due to the stop condition.
- The current `scripts/guards-manifest.tsv` has **106 non-comment rows**, not the requested 118. No baseline guard counts or prior base results were assumed.

### Setup and cleanup
- Created a clean detached worktree at `c17c86a8935679b948c80dd3ba019f14bda0069e`; target checkout remained clean at `7d2d7faf3480eeec12a048f3be97cbe9c6a752aa`.
- Initialized a private PostgreSQL 16 cluster with `en_US.utf8`, vector available, bound only to `127.0.0.1:55432`. It was not used after the stop condition and was stopped successfully; port 55432 has no listener. No system clusters were changed.
- Verified the main-provided rebuilt addon before stopping: `/var/tmp/m3/a1m/rust/target/addon/gbrain_engine.linux-x64-glibc.node`, SHA-256 `a33f7fdeae1a366781c6bba873298ba83b6a249d80bd4e05a035f088d53a48c2`. No Rust lane used it.

### TESTING COVERAGE
| Lane | Pre-fix parent completed | Target completed | Outcome | Scope / reason |
|---|---:|---:|---|---|
| PGLite baseline3216 (non-Rust) | 116/116 files at `c17c86a893` | 44/116 files | PARTIAL | Current recovered glob is 116, not evidenced historical 100; pre-fix parent is not ruling base; target interrupted by MUST stop. |
| PGLite/Rust baseline609 | 0/66 | 0/66 | NOT RUN | Stop condition hit before Rust execution; rebuilt addon verified but unused. |
| PostgreSQL baseline3245 (non-Rust) | 0/116 | 0/116 | NOT RUN | Stop condition hit before PostgreSQL test execution. |
| PostgreSQL/Rust baseline610 | 0/66 | 0/66 | NOT RUN | Stop condition hit before Rust/PostgreSQL execution. |
| Current manifest guards | 0/106 | 0/106 | NOT RUN | Manifest differs from requested 118; stop condition prohibited starting guards. |

### Results captured before stop
- Command (pre-fix-parent PGLite): `bun --no-env-file test --timeout=60000 <each of 116 recovered files>` with no PostgreSQL `DATABASE_URL` and Rust flags unset, in worktree `c17c86a893`.
  - Result: 114 passing files, 2 failing files; 2,642 tests passed and 8 failed. Failures were `test/rust-engine-store-boundaries.test.ts` (one failing design-total assertion) and `test/shadow-adapter-identity.test.ts` (seven adapter digest/version failures). These failures were preserved, not fixed.
- Command (target PGLite): same command and environment, halted by user-directed MUST stop after 44/116 files.
  - Result at interruption: 42 passing files, 2 failing files; 1,149 tests passed and 8 failed. The two observed target failures were the same file names as the pre-fix-parent failures. No parity conclusion is valid because the target lane did not complete.
- Focused Rust coverage, verified by main: 7 passing tests in `rust/crates/gbrain-store/src/persistence/carry/tests/batch_split.rs` covering JSON-null refusal and delayed sealed-state writes.
- Full typecheck, verified by main: job `f1f848fc` exited 0.
- Full Cargo workspace, verified by main: exit 0; 3,553 passed, 0 failed, 24 ignored across 274 groups. gbrain-store subset: 3,492 passed, 0 failed, 24 ignored across 268 groups. Log: `/var/tmp/m3/split2-workspace.txt`.

### Unit-test audit
The approved ruling consists of the fail-first test commit `c17c86a893` plus target fix `7d2d7faf`. `batch_split.rs` includes all seven relevant focused tests: one carried-request intent JSON-null case; four transactional JSON-null refusal cases for receipt `outcome`, `authority`, `error_detail`, and worktree `manifest`; and `delayed_follow_and_claim_refuse_after_acceptance_without_any_write` plus `delayed_claim_alone_refuses_after_acceptance_without_any_write`. Main verified these seven focused tests pass. This audit identifies no missing seed/follow coverage claim.

### Raw evidence
- Per-lane logs and commands: `/var/tmp/m3/split2-gates/`
- Partial PGLite per-file comparison: `/var/tmp/m3/split2-gates/pglite-partial-comparison.tsv`
- Lane summary: `/var/tmp/m3/split2-gates/lane-summary.txt`
- Private PostgreSQL init/start/stop logs: `/var/tmp/m3/split2-gates/pg-init.log`, `/var/tmp/m3/split2-gates/pg-start.log`, `/var/tmp/m3/split2-gates/pg-stop.log`
