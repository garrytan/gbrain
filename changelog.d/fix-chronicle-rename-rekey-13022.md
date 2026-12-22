---
bump: patch
important: data-loss
---

**Renaming a page keeps its Life Chronicle events and timeline.**

### Fixed
- Renaming a meeting, conversation or calendar page no longer deletes the events and timeline entries extracted from it. Before, the next nightly run read the rename as a deletion, retired the events and never extracted the page again. This covers managed and unmanaged brains on PGLite and Postgres (#13022, contributed by @DaCal90).
- Events stay hidden from remote callers when the page they came from is private, including after that page is renamed or another page takes its old name.
- Held and extracted facts, retry limits and recorded extraction spend follow a renamed page.
- The experimental Rust engine, off by default, does not have this fix.
