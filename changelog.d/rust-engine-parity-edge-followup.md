**A Rust brain now words its empty-overwrite refusal and its NaN fact refusal the way PGLite and Postgres do; the fan-out edge list is now chosen the same way on every engine.**

### Fixed
- Adding a fact with a NaN confidence on a Rust brain now fails with the same SQL error (code 23514, a check constraint violation) that PGLite and Postgres give.
- The refusal for writing an empty body over a page with content now counts the stored size in the same unit and uses the same dash as PGLite and Postgres, and for a large (segmented) page it now gives the size in bytes, as they do.
- When two or more link walks reach the same page by the same pages in the same order (links of different types between the same two pages, or links in both directions), the relational fan-out now returns the smallest edge list, compared as bytes, on every engine (PGLite and Postgres now break these ties by the edge text, as Rust does, and a Postgres brain with a linguistic collation picks the same list); before, PGLite and Postgres returned whichever the database produced first.
- More parity tests: the same refusals with their error class and code, whole-row fan-out ties and ordering, large-body byte checks, and meeting-page cases with padded types.
- Two known differences are pinned by tests and not changed here. A Rust brain gives a page with a lone half of an emoji (or tags that sort differently as bytes) a different content hash than PGLite and Postgres, and it also refuses NaN in page properties where they store null. Both are tracked as a follow-up work item.

<!-- behavior-change: rust_empty_overwrite_message_edge_followup -->
<!-- behavior-change: fanout_edge_tiebreak_edge_followup -->
<!-- behavior-change: rust_nan_fact_confidence_edge_followup -->
