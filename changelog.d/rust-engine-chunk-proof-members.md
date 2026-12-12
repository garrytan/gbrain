**On a Rust brain, the contextual-mode proof and the by-id history prune now run through the Rust store instead of refusing with an unsupported raw-SQL error.**

### Fixed
- The contextual-mode proof read each chunk's recorded embedding input, cleared the vectors it found stale and recorded the new input hashes as raw SQL; the by-id history prune of a page's inline versions did the same. They are now typed engine members (`readChunkInputHashes`, `clearChunkEmbeddingsByIds`, `writeChunkInputHashes`, `pruneInlineVersionsById`). PGLite and Postgres send the same statement text as before, so their answers do not change.
