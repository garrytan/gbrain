# A shadow copy an older seed wrote

`records.redb` is the record file of the store in `rust/crates/gbrain-store/tests/fixtures/shadow_seed_v0_60_766/`
(`store.json`, written by the v0.60.766.0 store crate): it has a seed manifest and no owner-only mirror marker.
`test/rust-engine-shadow-reseed-refusal.test.ts` copies it to a temp directory and opens it through the addon.

To rebuild it: load the records of `store.json` (skip `M\0seq`) into a new `RedbKv::open_path` file in a Rust test.
