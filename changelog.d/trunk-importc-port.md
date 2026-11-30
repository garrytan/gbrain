**With Postgres source binding on, an image re-import keeps its sync's deadline and cancel, and stops when it cannot verify a page's OCR history.**

`gbrain import` of an unchanged image reads the page's seal and its chunker version before it decides to skip the file.

### Fixed
- On Postgres, both reads stop at a cancelled sync and at the sync's deadline, and a request that is already cancelled sends nothing, as the raw statements they replaced did.
- With row-level source binding on (`GBRAIN_RLS_SCOPE_BINDING=1`), a read that runs under a sync deadline keeps that deadline, the sync's cancel and the cancel of the request it serves, and binds the page's source inside the same bounded transaction.
- With source binding on, both reads run bound to the page's source. When the chunker-version read cannot see the page, the import stops with `provenance_unverified` instead of treating the page as trusted.

With source binding off, Postgres and PGLite send the same statements as before. Nothing to do on upgrade.

<!-- public-surface: no-behavior-change: an opt-in Postgres setting; no command, flag or exit code changes -->
