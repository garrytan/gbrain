**Add an opt-in Rust record store in which a save writes only what it changes.**

### Added

- Add the `gbrain-records` crate under `rust-next/stage1-integrated/`. It keeps one row for each page, text, chunk, version, link, timeline entry, take, fact and request in a single `redb` file, behind a small log that confirms saves. Nothing uses it yet: PostgreSQL and PGLite stay GBrain's engines.
- Decide who may read a page, fact, link, entry or take in one place, for direct reads, older snapshots and search. People the owner adds read everything in the sources they were given, except pages and facts marked `private`: those are only for the person who owns them. The store never sets the mark by itself, and a save that leaves it out keeps it.
- Purge pages and facts from the store's file and its log, and say when that is finished. What was taken from a purged page goes too, wherever it is written, and pages that GBrain made from it are deleted and stay out of every answer until they are written again. Backups made earlier may still hold the text.
- Back up and restore the store. It gives a list of everything purged, and a restore leaves out what is on that list.
- Load another database's rows as they are, with the numbers they are to have, what was purged there, and a place for what the store has no field for. A brain that is only half loaded doesn't open.
