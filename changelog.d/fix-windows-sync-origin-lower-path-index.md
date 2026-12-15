**Windows sync origin checks now use an expression index instead of scanning every page in the source.**

### Fixed
- Added an online expression index (`pages_source_lower_path_idx`) on `pages (source_id, lower(replace(source_path, chr(92), '/')))` where `source_path IS NOT NULL` so Windows case- and slash-folded lookups in `assertSyncPageOrigin`, `assertOriginUnclaimed`, and managed sync avoid full-source scans on every synced file ([#11202](https://github.com/garrytan/gbrain/issues/11202)).
- PostgreSQL builds the index concurrently without blocking reads or writes, and PGLite builds it inline during schema upgrade.
- Contributed by [@vadimcomanescu](https://github.com/vadimcomanescu) in [#11203](https://github.com/garrytan/gbrain/pull/11203).
