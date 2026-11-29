**With Rust engine shadow follow on, a write is now sent the moment it is called, so a later save of the same page can no longer land before it.**

### Fixed
- Before this fix, with shadow follow on, a write outside a transaction waited for a shadow read before it ran, so a later save of the same page could land first (for example, a page deleted and saved again right away could end up deleted). The follower now reads the page ids a write names after the write answers, and describes a write that can delete rows at the table level, so its tables get a table-level recheck instead of a row-by-row update.
