**The optional Rust store engine gains keyword search, vector search, guest pages and more of its shared store code. The Rust engine stays off by default.**

### Changed
- The Rust store now carries its own keyword search index, which folds new writes in small steps so that a page save does not wait for a full index rebuild.
- The Rust store now stores and searches page vectors.
- The Rust store now keeps guest pages and their promotions, and the read paths that the doctor, export and import commands use.
- The Postgres and PGLite engines gain a few read-only helpers that the Rust store's checks use. They do not change what a brain on either engine returns.
- `gbrain engine shadow seed` now stops with the reason `null_array_element` when a Chronicle ledger row holds an array with a NULL element, which Postgres allows but no gbrain writer makes. The message names the row by its key and says how to fix that one row (an SQL line for a flat array, a hand edit otherwise), where it used to stop with a generic store error.
- Nothing else changes for a brain on PGLite or Postgres.
