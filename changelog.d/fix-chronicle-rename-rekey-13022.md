---
bump: patch
important: data-loss
---

**Renaming a page keeps its Life Chronicle events and timeline.**

### Fixed
- When sync carries a page across a rename, the events and timeline entries extracted from it stay. Before, the next nightly run read the rename as a deletion and removed them, and the page was not extracted again until its text changed. This covers managed and unmanaged brains on PGLite and Postgres (#13022, contributed by @DaCal90).
- The fix applies to renames synced after you upgrade. For a page renamed before the upgrade, the first nightly run moves its events to the new name. It does not bring back events an earlier release already removed. To get those back, change the page's text and sync, and gbrain extracts it again (usually one paid chat call). A page older than `chronicle.auto_recent_days` (default 30 days) also needs `gbrain chronicle-backfill`.
- Events stay hidden from remote callers when the page they came from is private, including after that page is renamed or another page takes its old name.
- A held Life Chronicle result does not follow a rename. The rename drops it, and the page is judged again after its text next changes.
- The experimental Rust engine, off by default, does not have this fix. There, Life Chronicle records still point to a page's old name after a rename. On that engine, an event from a private page may not stay hidden after the page is renamed.
