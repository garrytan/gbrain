**Added disabled-by-default scoped rule resolution with speaker-authority precedence, preserved exceptions, historical as-of queries, and embedding-free read-your-write (GST-7076).**

### Added
- **Scoped corrections and deterministic rule resolution (GST-7076)** — Added `src/core/facts/rule-resolution.ts` and `src/core/facts/rule-resolution-pure.ts` behind `memory_moment.rule_resolution` (default off), resolving active scoped rules and confirmed standing rules across PGLite and Postgres 16 with atomic compare-and-set supersession, conjunctive exception evaluation, comparable-authority conflict uncertainty, durable withdrawal enforcement, and zero extra model or embedding calls.
<!-- public-surface: no-behavior-change: additive disabled-by-default memory_moment.rule_resolution runtime config key -->
