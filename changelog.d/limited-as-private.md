**You can now copy a brain to the opt-in Rust engine even when some of its pages are limited to certain readers.**

### Added
- `gbrain engine copy --limited-as-private` and `gbrain engine compare --limited-as-private`. Pages that name their readers, pages in a folder with its own readers, and what GBrain made from them are private in the copy, for the brain's owner alone. A member who reads only pages that name him is disabled there. Without the flag such a brain is still refused, and nothing changes in your Postgres brain ([guide](docs/guides/copy-to-rust-engine.md)).

### Changed
- `gbrain engine copy` asks a Postgres brain on another machine far fewer questions, so a copy from there takes much less time.
