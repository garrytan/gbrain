# EMBER-p16.4 V22 rotation archive

Archive-only: final V22 catalog-declaration repair, plan, replay recipe, and receipts. Not a trunk candidate and not a request to rerun anything.

## Repair

`plan.json` changes 26 existing `5.1i` through `8.4` overrides for `test/engine-parity/trust-review-catalog.test.ts`: remove only `upsertWriteGateHold` and `upsertWriteGateReceipt` from metadata. Test body/assertions unchanged. `catalog-declaration-map.json` holds prior/new object IDs.

The materialized V22 5.1i tree passed cutter guards. `materialize-v22.sh` records the conditional cutter replay command for a fresh output only.

## Completed evidence

- Coverage wrote `593/1209`.
- Catalog PGLite: `1 pass`, `0 fail`, `8 expect()` calls.
- Write-gate PGLite: `5 pass`, `0 fail`, `27 expect()` calls.
- `receipt-sha256s.txt` inventories output hashes.

## Interrupted/blocked

`rust-tally-write.log` records the exact V22 addon absence at `rust/target/addon/gbrain_engine.linux-x64-glibc.node`; no V22 Rust TSV is claimed. The prior exact Rust build was blocked because `cargo` was absent. PostgreSQL remains unverified; no database was created.

V19 contains canonical HOLD_PAGE mutant/red/restoration evidence in the p16.4 scratch archive. Strict totals remain `c: 63/132`, `d: 72/172`.
