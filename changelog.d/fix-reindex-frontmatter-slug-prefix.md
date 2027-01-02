**`gbrain reindex-frontmatter --slug-prefix` works again instead of failing with "invalid escape string".**

### Fixed
- Any run scoped with `--slug-prefix` failed before reading a page, because the SQL `ESCAPE` clause carried two backslashes. It now uses one, matching how the prefix is escaped, so a scoped run reindexes only the pages under the prefix, with `_` and `%` in the prefix read literally.
