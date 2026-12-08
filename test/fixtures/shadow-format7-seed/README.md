# A shadow store the previous build seeded at format 7

`records.redb` and `FORMAT` are a closed store with a seed manifest and one imported `config` row, with the format
number at 7 in both: what a build before the seeded-store number (19) left behind. It was made by the store crate's
`partial_dir` test helper (`rust/crates/gbrain-store/src/seed/format_tests.rs`: a seeded store whose format record is
set back to 7).
`test/shadow-store-admission-format7.test.ts` copies it to a temp directory and opens it through the admission.

`snapshot/` is a snapshot of that store (`records.redb`, `FORMAT`, `SNAPSHOT.json`) taken by a build whose native
store format was 7 (it kept the store at 7 with `keepSeedFormat` and called `snapshotTo`). This build cannot take such a
snapshot itself: any writable open of a seeded store at an older native format upgrades it and moves it to 19 in one
write transaction. `test/backup-rust-restore-format7-seed.test.ts` archives this snapshot unchanged and restores it.
