**A Rust brain now stores odd text and numbers, and words its empty-overwrite refusal, the way PGLite and Postgres do; the fan-out edge list is now chosen the same way on every engine.**

### Fixed
- A Rust brain hashes a page that holds a lone half of an emoji (or tags that sort differently as bytes) like PGLite and Postgres, still refuses to save content that it purged under the old hash, and stores NaN and -0 in page properties the way they do (as null and 0) instead of refusing NaN.
- Adding a fact with a NaN confidence on a Rust brain now fails with the same SQL error (code 23514, a check constraint violation) that PGLite and Postgres give.
- The refusal for writing an empty body over a page with content now counts the stored size in the same unit and uses the same dash as PGLite and Postgres, and for a large (segmented) page it now gives the size in bytes, as they do.
- When two or more link walks reach the same page by the same pages in the same order (links of different types between the same two pages, or links in both directions), the relational fan-out now returns the smallest edge list, compared as bytes, on every engine (PGLite and Postgres now break these ties by the edge text, as Rust does, and a Postgres brain with a linguistic collation picks the same list); before, PGLite and Postgres returned whichever the database produced first.
- More parity tests: the same refusals with their error class and code, whole-row fan-out ties and ordering, large-body byte checks, and meeting-page cases with padded types.

<!-- behavior-change: rust_empty_overwrite_message_edge_followup -->
<!-- behavior-change: fanout_edge_tiebreak_edge_followup -->
<!-- behavior-change: rust_nan_fact_confidence_edge_followup -->
<!-- behavior-change: rust_page_content_hash_edge_followup -->
