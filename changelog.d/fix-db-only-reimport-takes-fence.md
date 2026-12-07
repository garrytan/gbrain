**Re-importing an unchanged file on a `storage.db_only` source now skips cleanly without retiring accepted takes into `generation_held`.**

### Fixed
- Re-importing a byte-identical source file on a `storage.db_only` source previously compared the raw source body (which lacks DB-managed `## Takes`, `## Facts`, and `## Links` fences) against the stored DB body, causing a false hash mismatch that rewrote the page and retired accepted takes to `generation_held`. Standard inline managed and unmanaged `db_only` imports now compare content outside managed fences, skip unchanged files as no-ops, and preserve existing managed fences cleanly when genuine edits outside those fences are imported (reported by @ikatsura, fixes #11182).
