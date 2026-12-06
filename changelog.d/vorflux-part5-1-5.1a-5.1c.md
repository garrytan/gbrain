**The Rust engine's next storage members land on master, not called yet, and a purged or withdrawn fact stays hidden on Postgres after the fingerprint upgrade.**

### Added
- Rust engine parts 5.1a to 5.1c: native store members for access credentials, grants, page and private visibility, the journal, the store codec and the persistence schema, with savepoint transactions, the sync lease, the fact embedding backfill and the owner IPC member classes. Most of them have no caller yet (72 engine methods are listed as not called); `gbrain init --rust` still exits 2 until the later parts land.
- `gbrain doctor --json` lists the byte-order slug index on the persistence request table (`persistence_requests_source_slug_c`) with the other online indexes.

### Fixed
- On Postgres, a purge or a withdrawal recorded under a claim's fingerprint from before the v353 fingerprint upgrade still matches that claim, so the claim stays hidden when its text has an unusual space character.
- On Postgres, a fact purge also redacts belief history recorded under the claim's pre-upgrade fingerprint, so `gbrain history` shows no plaintext of a purged claim.
