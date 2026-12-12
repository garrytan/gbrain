**A Rust brain reports a damaged page record as a store error instead of crashing during link walks.**

### Fixed
- When a link walk meets a page record that has lost its id key, the Rust brain now refuses with a `store_corrupt` error that names the page id, where it used to panic and take the process down.
