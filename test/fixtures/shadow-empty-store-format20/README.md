# An empty shadow store an older build created

`records.redb` and `FORMAT` are a closed store with no seed manifest and no seed progress, with the format number at
20 in both: what a build before format 25 leaves when it creates the store and stops before the seed writes anything.
It was made in a store crate test (`rust/crates/gbrain-store/src/seed/format_tests.rs`): a fresh store opened and
closed, then `set_record_raw(dir, 20)`.
`test/shadow-seed-command.test.ts` copies it into a shadow directory and shows that the seed refuses it
(`incompatible_build`) and that `gbrain engine shadow seed --restart` clears it and the seed then finishes.

To rebuild it: in a Rust test, `drop(open(&dir)); set_record_raw(&dir, 20);` and copy `records.redb` and `FORMAT` here.
