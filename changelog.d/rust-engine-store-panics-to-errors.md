**A Rust brain reports a damaged page record as a typed store error during link walks.**

### Fixed
- When a link walk meets a page record that has lost its id key, the Rust brain now refuses with a `store_corrupt` error that names the page id. It used to panic, which reached callers only as a generic `internal_error`.
