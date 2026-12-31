**Rust engine: you can go back to Postgres after deleting pages there, and more of a move is checked.**

### Fixed
- `gbrain engine back` stopped on Postgres when a page had been deleted or purged on the Rust engine whose file was in a Git folder that gbrain only reads. Nothing was lost, but the brain stayed on the Rust engine. Now the page is deleted in the old brain too, and the way back gets to its end.
- On the Rust engine, a timeline entry is read by whoever may read the page of its event, as on Postgres.

### Changed
- On Postgres and PGLite, finding the pages that a page was made from (`derived_from`) takes index lookups only. Postgres expects about 40% less work for each page in a remote read.

### Added
- The guide to the move says what marking a page private does there: it closes that page, and pages made from it are marked by themselves.
