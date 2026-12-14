---
kind: fix
---
PGLite and Postgres now break ties between fan-out walks by the edge text, the same way the Rust engine does. When two paths to the same page pass through the same pages in the same order, which happens when two links of different types join the same two pages or when links run in both directions, the path_edges that relational fan-out reports is now the smallest edge list, compared as bytes, on all three engines (Postgres compares it with the "C" collation, so a brain created with a linguistic collation picks the same list). Before, PGLite and Postgres returned whichever of the tied lists the database produced first, so the same brain could report a different list after an unrelated change. The pages found, their order and their hop counts are unchanged.
