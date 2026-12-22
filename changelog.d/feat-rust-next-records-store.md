**Add an opt-in Rust record store in which a save writes only what it changes.**

### Added

- Add the `gbrain-records` crate under `rust-next/stage1-integrated/`. It keeps one encrypted row for each page, text, chunk, version, link, fact and request in a single `redb` file, behind the existing `gbrain-wal` log. Nothing uses it yet: PostgreSQL and PGLite stay GBrain's engines.
- Decide who may read a page in one place, for direct reads, older snapshots and search, and check it against answers recorded from GBrain's own access code.
- Make purged content unreadable in every backup of the rows by erasing the page's key. A purge reports itself unfinished until every known copy of the keys has followed.
- Back up and restore the store, keep copies of its keys, and refuse keys that are older than the rows or belong to another brain. A purge never opens the pages made from what it removed.
