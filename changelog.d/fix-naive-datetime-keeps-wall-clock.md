**A frontmatter datetime written without a zone no longer shifts by the brain's timezone on reindex or export.**

### Fixed
- With `brain.timezone` set, a value like `date: 2026-03-01 01:00:00` was read correctly on import, but stored as a UTC timestamp (`2026-03-01T01:00:00.000Z`). `gbrain reindex-frontmatter`, the effective-date backfill and `gbrain export` then read it as UTC and moved the page by the zone offset, often to another day, while `doctor` reported nothing. The stored value now keeps the wall-clock text the author wrote, so every later read applies the brain's timezone again. Pages stored before this fix keep their old value until their file changes.
