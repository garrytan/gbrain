REVIEWED_TREE: 374e24613a9f87ff42c570512089e24c41a10dcb /var/tmp/c1/wt
REVIEW_VERDICT: blocking=0

**[P3] Fixture cleanup misses initialization failures** — `test/c1-carry-fresh-rust-mcp-lineage.test.ts:95`

The new `try` starts after the CLI initialization, output assertions, and config parsing. If any of those steps fail, `openFreshBrain` exits without removing the temporary directory. Neither caller receives `home`, so their cleanup cannot recover it. Repeated initialization failures can accumulate abandoned databases on CI workers. Move the `try` immediately after `mkdtempSync` to cover the entire fixture setup.

Severity: Low  
Blocks: no

Recommendation: Merge with a cleanup follow-up because initialization failures can still leak temporary fixture directories without affecting production behavior.
VERDICT: FINDINGS