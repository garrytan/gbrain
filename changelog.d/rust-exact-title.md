**On the opt-in Rust engine, looking somebody up by name finds their page first.**

### Fixed
- On a brain with `"engine": "rust-next"`, a search that is exactly a page's title now puts that page first, as PostgreSQL and PGLite do. Before, notes that say the name more often came before it. On 150 exact names in 2,680 made-up pages the right page came first 14 times before and 150 times now, and 150 other questions kept their order. A page that a newer one replaced isn't put first, and neither is a title that more than three pages have. Contributed by @DaCal90, who measured it and showed where the change belongs.
- Two agents with different keys that both name their `delta` session `main` no longer take each other's news.

The rules are in the [engine reference](docs/reference/engines-internals.md#the-rust-next-engine-a-preview). Nothing changes for other brains.
