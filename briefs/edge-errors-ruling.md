# Ruling EMBER-parity-followup-errors-1 (Ember's), on rust-engine/parity-edge-followup 21e6f095d4

Decision 1 (F1 identity):
- NaN fact confidence: NOT a/b/c. Rust facts member must emit what SQL emits: route its `constraint_violation` through src/core/rust-engine/store-members/constraint-errors.ts (or the PG_CODE map in access.ts) so the error carries code 23514, the same constraint name and table name, and a byte-identical message. Red parity case first, then fix. No divergence row.
- Empty body over a stored page, and slug with NEL: 1b with conditions:
  (i) PG arm must record its error code (today "not recorded" = harness gap; fix it, do not paper over it).
  (ii) Class and message byte-identical on all 3 arms.
  (iii) Per input, add a case rendering the error through the CLI --json path and the MCP tool-error path (renderCliError / toolErrorResult with toAgentError, src/core/agent-output.ts:871-896); assert envelopes byte-identical on all 3 engines. If either differs, that is a parity break: make Rust match at that surface, no divergence row.
  (iv) If (iii) passes, one named divergence row per case: typed code exists only on the Rust engine member, never reaches CLI/JSON or MCP output; points to rust/README.md "Error codes".
  (v) Strict code compare where the SQL error has a code stays in F1. Loosen no other case.
- 1a refused (changes PGLite/PG product errors). 1c refused (merges fields, loosens compare).
- Ember's reading: user-facing empty-body refusal is OperationError('invalid_params') at src/core/persistence/page-prepare.ts:1192, before the engine on all 3 engines; must still be proven by test.

Decision 2: 2a accepted, keep 38e1a9733a, conditions:
  (i) Red first: the 6 tie cases must fail, or be shown nondeterministic, on at least one SQL arm without 38e1a9733a. Evidence in the PR body.
  (ii) Behavior-change row: SQL engines now break fan-out ties by edge text, the same way as Rust.
  (iii) New key compares the same way as the path key above it. On PG en_US follow the ASTRA-006 treatment (count, members, limit where collation can reorder). Name it in the body. Do NOT add COLLATE to the existing key in this PR.
  (iv) links.test 32/32 and tie cases pass on 3 engines. No existing test loosened.

Before READY: rerun the full gbrain-store crate; full parity suite on 3 engines at final head; real SHIP_RECEIPT (run ship-edge-1); body lines (sandbox-login line, "owner go-ahead, Dec 11 2026", "an outside Astra 6.3 audit"); branch from current master with red commits first. This PR is the 11476 F1-F9 + ASTRA-004/005/006 follow-up.
