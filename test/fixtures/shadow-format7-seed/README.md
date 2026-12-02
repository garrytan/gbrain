# A shadow store the previous build seeded at format 7

`records.redb` and `FORMAT` are a closed store with a seed manifest and one imported `config` row, with the format
number at 7 in both: what the build before the seeded-store number (19) left behind. It was made by the store crate's
`partial_dir` test helper (`rust/crates/gbrain-store/src/seed/format_tests.rs`: a seeded store whose format record is
set back to 7).
`test/backup-rust-restore-format7-seed.test.ts` copies it to a temp directory, archives it without moving its number
(`keepSeedFormat`) and restores the archive.
