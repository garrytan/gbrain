**The optional Rust engine's vector search no longer reads a record for every chunk that ties on distance, so a small result limit bounds its work.**

### Fixed
- Rust engine (off by default): when many chunks share one embedding, `searchVector` read and held the chunk record of every tied chunk to order the tie by chunk id, whatever the limit. The in-memory vector index now keeps each vector's chunk id, and the search takes a run of equal distances a window at a time. A 10,000-chunk tie under `limit: 1` read 10,000 chunk records before the fix and none after. Results are unchanged, row for row, on PGLite, Postgres and Rust.
