---
important: regression
---
**Isolate point-in-time `query --until` reads from post-cutoff pages, supersession, graph signals, and saved facts, and add `--since` / `--until` parity to `search` across CLI and MCP.**

<!-- behavior-change: temporal_cutoff_isolation_gst6937 -->

### Fixed
- Point-in-time `query --until` no longer leaks post-cutoff records through `superseded` / `superseded_by` / `supersede_penalty` downranking, backlink counts, adjacency boosts, exact-lookup slug or identifier probes, alias hop, alias fan-out, relational recall, redirect collapse, filter hints, or saved facts and slot ends across PGLite and PostgreSQL.
- `search` now honors `--since` and `--until` across CLI and MCP (starter and full surfaces, hybrid and `match="keyword"` pagination with bound cursors) and fails closed on invalid dates or unknown parameters instead of silently ignoring cutoff parameters.
- Rust store adapters fail closed with `engine_capability_missing` when an unmodeled `beforeDate` cutoff reaches a post-fusion, alias, or generated-page read.
