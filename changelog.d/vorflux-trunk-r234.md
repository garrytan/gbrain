**The optional Rust store engine gains keyword search, vector search, guest pages and more of its shared store code. The Rust engine stays off by default.**

### Changed
- The Rust store now carries its own keyword search index, which folds new writes in small steps so that a page save does not wait for a full index rebuild.
- The Rust store now stores and searches page vectors.
- The Rust store now keeps guest pages and their promotions, and the read paths that the doctor, export and import commands use.
- Nothing changes for a brain on PGLite or Postgres. Only the Rust store code under `rust/` and its tests change.
