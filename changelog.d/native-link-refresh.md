**Rust link writes now update temporal relationship state in the same transaction.**

### Fixed
- Refresh state and event relationships after six served link writers, including removals and multi-origin batches.
- Keep public relationship evidence independent of caller privileges and resolve temporal types separately for each brain.
- Refuse the unavailable Rust stale-relationship sweep explicitly; existing stale state and origin/privacy changes still need repair elsewhere.

<!-- behavior-change: rust_link_relationship_refresh -->
