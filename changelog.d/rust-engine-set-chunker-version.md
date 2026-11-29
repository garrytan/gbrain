**On the Rust engine, an import now records each page's chunker version itself, the same as PGLite, instead of failing with `engine_capability_missing`.**

### Fixed
- The Rust engine serves `setChunkerVersion`: it stamps the page's chunker version in the named source (the default source when none is named), on a live or a soft-deleted page, and a missing page changes nothing. A version that is not a whole number from -32768 to 32767 is rejected and the page keeps its version.
- The shadow adapter version moves to 46, so shadow evidence starts a new epoch for this change.
