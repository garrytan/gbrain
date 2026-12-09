# A seeded shadow store whose format record is gone

`records.redb` and `FORMAT` are a closed store with a seed manifest (seed id `seed-1`) and no format record in the
records: what damage to the record file leaves behind. `FORMAT` still names the current seeded format. It was made by
the store crate's `seeded_dir` test helper with the format record deleted by `drop_format_record`
(`rust/crates/gbrain-store/src/seed/format_tests.rs`).
`the_fixture_without_a_format_record_is_a_seeded_store_the_seed_check_refuses` in that file checks it, and
`test/shadow-store-admission-format7.test.ts` copies it to a temp directory and opens it through the admission, which
must refuse it as damaged and leave every byte unchanged.

To rebuild it: in a Rust test, call `seeded_dir`, then `drop_format_record`, and copy `records.redb` and `FORMAT` here.
