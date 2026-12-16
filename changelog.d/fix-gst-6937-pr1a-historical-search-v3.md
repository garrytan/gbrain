---
important: regression
---
**Isolate point-in-time `query --until` reads from post-cutoff pages, supersession, graph signals, feedback weights, and saved facts, and add `--since` / `--until` parity to `search` across CLI and MCP.**

<!-- behavior-change: temporal_cutoff_isolation_gst6937 -->

### Fixed
- Point-in-time `query --until` no longer leaks post-cutoff records through `superseded` / `superseded_by` / `supersede_penalty` downranking, backlink counts, adjacency boosts, salience takes or emotional weight, unversioned retrieval feedback weights, exact-lookup slug or identifier probes, alias hop, alias fan-out, relational result rows, two-pass structural expansion, redirect collapse, filter hints, or saved facts and slot ends (including facts backed by post-cutoff provenance pages) across PGLite and PostgreSQL.
- `search` now honors `--since` and `--until` across CLI and MCP (starter and full surfaces, hybrid and keyword pagination with date-bound cursors) and fails closed on invalid dates or unknown parameters while ignoring empty or whitespace bounds cleanly.
- Rust store adapters fail closed with `engine_capability_missing` when an unmodeled `beforeDate` cutoff reaches post-fusion, alias, takes, or generated-page reads while preserving unfiltered caller `dedupOpts` parity.
