# A1 (afef181119) cross-check against four A2 Gemini findings

Base: 72efafbb62. A1 head: afef181119 (Rust-only plus changelog, RUST_STORE_CRATE_BOUNDARIES.md, test/rust-engine-store-boundaries.test.ts). A1 TS half (managed-carry) is not in afef181119; it lands in c1243c6e63.

## 1. N3 (`::text` on timestamptz outside UTC/ISO session): NO HIT at afef181119

- The managed-carry TS does not exist at afef181119. `git ls-tree` finds no `managed-carry*` file in src/core/engine-sql or src/core/engine-swap. The A1 TS-side diff is empty.
- The only TS `writer_version_cutoff` reads at afef are existing doctor code: `src/commands/doctor/checks/writer-version.ts:16`, `src/core/engine-sql/doctor-persistence.ts:343`, `src/core/persistence/writer-versions.ts:78`. They are not on the carry path.
- Rust carry parses timestamps from Postgres text (`seed/decode.rs:91` `ts()`, `:168` parser) and writes them as ISO. It never formats a timestamptz with `::text`.
- Informational, c1243c6e63: `src/core/engine-sql/managed-carry-tracking.ts:146` builds `jsonb_build_object(... ${row}.${c}::text ...)` for the key columns. `MANAGED_CARRY_KEYS` (lines 73-86) has no timestamptz key, so this does not hit N3. Keys include `sync_wanted_markers: ['source_id','intent']`, where `intent` is a jsonb-typed key, so check its `::text` form if that column is typed jsonb. `managed-carry-tracking.ts:507` also uses `c.key::text` on an evidence table. Not verified against the digest-session rule.

## 2. N4 (primary reads without row_security=off): NO HIT at afef181119

- No TS at afef. Rust has no `row_security` set_config anywhere. Hits are only in the owner_only_marks mark name (`rust/crates/gbrain-store/src/owner_only_marks.rs:158`, `:285`), which is unrelated.
- Informational, c1243c6e63: `src/core/engine-sql/managed-carry-reads.ts:44-45` defines `disableRowSecurityForTransaction` (`set_config('row_security','off',true)`). `src/core/engine-swap/managed-carry.ts:22` imports it and `:123` applies it inside `withDigestSession(primary, ...)`. `managed-carry-tracking.ts:542` applies it to the delta read.
- Not fully verified: I did not check every one of the roughly 58 SELECTs in managed-carry-tracking.ts and 9 in managed-carry-reads.ts for a `withDigestSession` wrapper. Spot checks are consistent.

## 3. C9 (serial-file manifest, rust-engine lane, addon-job visibility)

- Serial files added vs 72efafbb62 at afef181119: 0. The A1 test diff adds only `test/rust-engine-store-boundaries.test.ts`, which is not a serial file.
- `bun test test/scripts/serial-files.test.ts` in /var/tmp/m3/a1m (frozen install ok): rc=0, 11 pass, 0 fail, 532 expects. Output in /var/tmp/m3/a1m-serial.txt.
- `test/rust-engine-store-boundaries.test.ts` does not need the addon. It has no napi/.node/cargo dependency. Its only "cargo" mention is a comment (line 1502), and it has `skipIf(win32)` guards. It is run in the rust-engine.yml workflow at line 232 (`bun test --timeout=60000 test/rust-engine-store-boundaries.test.ts`). It is also covered by the path filter `test/rust-engine-*.test.ts` (rust-engine.yml lines 83, 123). It is listed in scripts/structural-suites.tsv. Lane coverage: yes.
- Informational, c1243c6e63: 5 new serial files have no row in scripts/serial-files.tsv and no literal lane in .github/workflows/rust-engine.yml:
  - test/engine-swap-abort.serial.test.ts
  - test/engine-swap-carry-residue.serial.test.ts
  - test/engine-swap-managed-carry-exits.serial.test.ts
  - test/engine-swap-managed-carry-run.serial.test.ts
  - test/engine-swap-managed-carry-sequence.serial.test.ts
  A literal grep of rust-engine.yml on c1243 finds none of the five names (count 0 each). The workflow does list engine-swap-run and engine-swap-kill (lines 98-100). Glob coverage was not verified. The `serial-files.test.ts` gate will fail on c1243 for these five until rows are added. This is a real A1-TS-half defect to fix when that slice lands.
- Not verified: the rust-engine-pool-weights.tsv lookup and addon-job-census visibility for c1243's new Rust lanes.

## 4. C11 (export.rs NULL vs JSON null): NOT a live defect at afef181119 (the mirror exists only in the A1 carry-in path, and it is harmless there)

A1 has no export.rs (A1 carry is inbound only). The inbound decode is at:
- `rust/crates/gbrain-store/src/persistence/carry/rows.rs:202-203` `json_or_null`: SQL NULL and JSON `null` both become `Value::Null`.
- `rows.rs:206-208` `req_json`: uses `json_value(...).ok_or_else(null)`. SQL NULL raises `is NULL`. JSON `null` passes as `Value::Null`. NOT NULL jsonb columns therefore round-trip JSON null correctly.
- `rows.rs:189-200` `json_value`: `exact_json` returns `None` for SQL NULL and `Some(Null)` for JSON null, so the distinction exists at decode time.

Where the conflation happens:
- `rows.rs:328` `intent: json_or_null(row,"intent")` for `persistence_requests`. `src/schema.sql:2531` makes `intent jsonb` nullable, so a SQL NULL intent and a JSON-null intent both become `Value::Null` in the native record.
- `rows.rs:289` `Ty::Json => json_or_null` for nullable extra jsonb columns (recovery, error_detail, claim_phase). These are `filter(!is_null)` on lines 332, 374-377, 446, 514-518 and so forth, which conflates them the same way.

Why it is harmless in A1:
- The digest keeps them apart. `persistence/carry/derive.rs` `row_digest` (around line 102) hashes the raw SeedRow text: SQL NULL is `00`, while JSON `null` is the text `"null"` under `01`. So the entry digest and relation digest distinguish the two. The check at `check_entry` (around line 133) compares against that raw-text digest, not the decoded record.
- Nothing in A1 writes the record back to Postgres as jsonb. `grep Col::Json` and `export` find nothing in the A1 tree, so the NULL-mapping bug (A2 `export.rs:77-81`) has no A1 mirror that can change a stored value.
- Residual, informational: any future A1-side reader that re-renders `intent` from the native record cannot tell SQL NULL from JSON `null`. Consumers that check `intent.is_null()` (`cli_reads/doctor_persistence.rs:310, 527`) treat both the same, which matches the existing semantics.

## Summary
- N3: NO HIT at afef181119 (TS absent). c1243 informational: `managed-carry-tracking.ts:146` `::text` on key cols, no timestamptz key.
- N4: NO HIT at afef181119 (TS absent). c1243: `disableRowSecurityForTransaction` used in managed-carry.ts:123 and tracking.ts:542; not exhaustively verified per read.
- C9: NO HIT at afef181119. serial-files.test.ts rc=0, 11/0. boundaries test needs no addon and is in rust-engine.yml:232. c1243: 5 serial files missing TSV rows and literal lanes (listed above).
- C11: NO HIT as a live defect at afef181119. Conflation exists at rows.rs:202-203 and :328 (nullable intent), but derive.rs row_digest keeps SQL NULL and JSON null apart and A1 has no jsonb write-back. Harmless in A1.
