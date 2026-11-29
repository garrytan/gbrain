**A Rust brain can read an image page's seal and a page's chunker version, which an image re-import checks.**

`gbrain import` of an unchanged image reads the page's seal and its chunker version before it decides to skip the file. Both reads are now typed engine members. The Rust store answers them, and PGLite and Postgres run the same SQL as before. A Rust brain reaches this check on a re-import only after the next part serves the first import's writes.

### Fixed
- On Postgres and PGLite, both reads stop at a cancelled sync and at the sync's deadline, as the raw statements they replace did.
- With row-level source binding on (`GBRAIN_RLS_SCOPE_BINDING=1`), a read that runs under a sync deadline keeps that deadline, the sync's cancel and the cancel of the request it serves, and binds the page's source inside the same bounded transaction.
- With source binding on, the chunker-version read reads through the page's source. When that read cannot see the page, the import stops with `provenance_unverified` instead of treating the page as trusted.

With source binding off, Postgres and PGLite send the same statements as before. Nothing to do on upgrade.

<!-- public-surface: no-behavior-change: Rust engine reads and an opt-in Postgres setting; no command, flag or exit code changes -->
