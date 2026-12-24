**Opening the search indexes of the native Rust engine never deletes embeddings.**

### Fixed

- `Indexes::open` in the opt-in `gbrain-search` crate used to delete every embedding of a column whose small `head` file was damaged, that was opened with another number of dimensions or for another brain, or that the caller didn't name. If a column's `slots` file was missing or empty, the next save overwrote its embeddings. It now stops with an error that says why, and changes nothing. To drop a column, delete its directory while the indexes are closed.
