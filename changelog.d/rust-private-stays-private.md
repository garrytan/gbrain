**On the opt-in Rust engine a forgotten fact is gone from every answer, and the same words saved by two people stay two facts.**

### Fixed
- With `"engine": "rust-next"`, `forget` now strikes out every row for the same readers that says the same about the same page, also one that a later fact had replaced and one on another page. A brain copied from Postgres to the Rust engine brings the facts you forgot there along as struck out.
- When two people save the same words, one for everybody and one privately, both keep their own fact, whatever the other saves or forgets.

### Changed
- When you save or move something private into a source that belongs to a member, the command line says who reads it there, and `gbrain pages move` says so in its preview.
- What `gbrain-engine restore` answers now says that access and purges are again as they were when the backup was made.

Contributed by @DaCal90. Nothing changes for other brains.

<!-- public-surface: no-behavior-change: only the opt-in rust-next engine answers these commands differently -->
