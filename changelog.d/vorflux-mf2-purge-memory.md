**Purging a page from a large Rust brain no longer reads every page body record of the brain for each step.**

<!-- behavior-change: rust_store_format_25_segment_text_index -->

### Fixed
- On the optional Rust store engine, a page purge, the cleanup of purged pages and the purge receipt's checks used to read and hold every page body row and every open upload's text list of the brain, once per 4,096 texts swept. On a brain with about 100,000 body rows that made a purge slow and its memory grow with the whole brain. The Rust store now keeps a small lookup from each stored text to the rows and open uploads that name it, so each step reads only the texts it checks. What a purge deletes and returns does not change, with one fix. The cleanup of purged pages now keeps a text that a closed upload recorded while a queued write still names that upload, as the PGLite and Postgres engines do.

### Changed
- The Rust store's format moves to 25 (a shadow store's to 26). The first writable open by this build adds the lookup in one transaction; until it commits, the store stays as it was.
- After this build opens a Rust brain or a shadow store, an older gbrain build refuses to open it (format 25, seeded 26); roll back by restoring a backup or reseeding the shadow.
- A shadow seed that an older gbrain build started and that was stopped part way is no longer resumed by this build. The seed now refuses it as `incompatible_build` before it opens the store, so the older build can still open and finish it. To continue with this build instead, run `gbrain engine shadow seed --restart`.
- When a shadow seed resumes a store, it now checks the whole store once, read-only, before it writes anything. It sets up only an empty store and opens only a healthy one at this build's format; any other damaged store is refused with `store_corrupt` and is left as it was. A healthy store at this build's format that a crashed gbrain process left behind gets the usual recovery and opens; it is not refused. The resume opens for writing only the record file it checked. If a restore puts another store in its place during the resume, the resume reads its `FORMAT` file again and checks the new store instead. An older, newer or damaged one is refused with no record changed; a cleanly closed one also keeps every byte.
- Nothing changes for a brain on PGLite or Postgres.
