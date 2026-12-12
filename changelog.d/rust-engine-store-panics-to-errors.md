**A Rust brain reports a damaged page record as a typed store error during link walks.**

### Fixed
- When a link walk meets a page record that the store cannot find by its id (the id key is gone, or it points at a record nothing holds), the Rust store now returns a `store_corrupt` error that names the page id. Callers of the Rust engine see it as `rust_store_unreadable` with reason `store_corrupt`. Before, the store panicked and callers got a generic `internal_error`.

<!-- behavior-change: rust_link_walk_store_corrupt_11480 -->
