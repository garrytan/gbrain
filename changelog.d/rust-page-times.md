**An agent can see what changed lately on the opt-in Rust engine.**

### Added
- `list_pages` and `gbrain list` work on a brain with `"engine": "rust-next"`: the pages a caller may read, by when they changed, by when they were made or by name, and by type, tag, folder or field.

### Changed
- That engine now keeps for each page when it was made and when it last changed in this brain, a pull included. After a brain is made again from its repositories, these are the times of the first and the last commit to the page's file, not the time of the rebuild. A copy from Postgres brings its own.
- A brain on that engine is opened as before. Once this version has opened it, an older one says that the brain is newer and leaves it alone.

What it does differently from PostgreSQL and PGLite is in the [engine reference](docs/reference/engines-internals.md#saving-on-the-rust-next-engine). Nothing changes for other brains.

<!-- public-surface: no-behavior-change: the opt-in Rust engine refused these commands before -->
