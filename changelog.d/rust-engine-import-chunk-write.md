**On the Rust engine, importing a page now writes its chunks and records the chunker version, the same as PGLite, instead of failing with `engine_capability_missing`.**

### Fixed
- The Rust engine's chunk write takes the chunker version, the page id and the deferred-seal option that an import passes. A write that names another page's id is refused and writes nothing.
- The shadow adapter version moves to 42, so shadow evidence starts a new epoch for this change.
