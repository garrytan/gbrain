**A Rust brain reports a damaged page record as a typed store error during link walks.**

### Fixed
- When a link walk meets a page record that has lost its id key, the Rust store now returns a `store_corrupt` error that names the page id. Callers of the Rust engine see it as `rust_store_unreadable` with reason `store_corrupt`. Before, the store panicked and callers got a generic `internal_error`.
