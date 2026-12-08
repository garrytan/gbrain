# EMBER-p16.4 V22 rotation archive

Archive-only final V22 catalog declaration repair, plan, recipe, and receipts. It is not a trunk candidate and does not authorize a rerun.

`plan.json` changes 26 existing `5.1i` through `8.4` overrides in `test/engine-parity/trust-review-catalog.test.ts`: it removes only stale `upsertWriteGateHold` and `upsertWriteGateReceipt` method declarations. Body and assertions are unchanged. `catalog-declaration-map.json` contains all prior/new object IDs.

The V22 5.1i materialization passed full cutter guards. The recorded `materialize-v22.sh` requires a fresh output directory.

Results: coverage generated `593/1209`; catalog PGLite `1 pass, 0 fail, 8 expect()`; write-gate PGLite `5 pass, 0 fail, 27 expect()`. `receipt-sha256s.txt` records hashes.

`rust-tally-write.log` records exact V22 addon absence at `rust/target/addon/gbrain_engine.linux-x64-glibc.node`; no V22 Rust TSV is claimed. Cargo was unavailable in the prior exact build attempt. PostgreSQL is unverified; no database was created.

V19 canonical HOLD_PAGE mutant/red/restoration proof remains in the p16.4 scratch archive. Strict totals unchanged: `c: 63/132`, `d: 72/172`.
