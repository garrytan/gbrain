---
important: regression
---

### Fixed
- **Stale `fence_absent` holds cleared when fact writers restore or repair `## Facts`** — Unprojected fact writers (`remember`, fact retirement, managed entity-fact publication, and unmanaged fence writes and adoption) now clear the page's `fact_fence` `fence_absent` hold inside the same write transaction once the page stores a parsed `## Facts` fence, instead of leaving the hold recorded until a later projected write. Locked with crash-robot `seed=25913` and targeted regression tests across PGLite and Postgres.
