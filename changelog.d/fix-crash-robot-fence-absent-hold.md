---
important: regression
---

**Clear stale missing-section holds as soon as fact writers restore a page's Facts table (GST-5993).**

### Fixed
- Clear recorded `fact_fence` `fence_absent` holds atomically when unprojected fact writers (`remember`, managed entity-fact extraction, and unmanaged fence appends or adoptions) restore a missing or previously unparsed `## Facts` section, instead of leaving the hold stuck until a later projected page write.
- Lock nightly crash-robot `seed=25913` (both PGLite and Postgres, with and without crash recovery) and immediate hold clearing across fact writers in regression tests.
