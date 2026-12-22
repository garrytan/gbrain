**Search finds pages in a non-English brain from every process, paged lists show each row once, and a silent expansion provider no longer fails a query.**

<!-- behavior-change: brain_fts_language_12596 -->
<!-- behavior-change: list_pages_source_cursor_12224 -->
<!-- behavior-change: query_expansion_deadline_12603 -->

### Fixed

- A process that does not set `GBRAIN_FTS_LANGUAGE` (an MCP server, autopilot, cron, a new terminal) now searches and rebuilds the schema in the language the brain was built in. It used English, missed words that were on the page and reported a true negative. If such a process also wrote to a brain in another language, rebuild it once after upgrading with the variable set, for example `GBRAIN_FTS_LANGUAGE=portuguese gbrain reindex-search-vector --yes`. (#12596)
- A schema update run under a different `GBRAIN_FTS_LANGUAGE` than the one an existing keyword index was built in now says so, and `gbrain doctor` fails with `fts_reindex_incomplete` until the index is rebuilt. `gbrain migrate --to postgres` builds the Postgres index in the language of the brain it copies. (#12596)
- Paged and limited lists return tied rows in one fixed order, so paging no longer skips or repeats items. This covers `extraction_pending`, `list_pages`, `resolve_slugs`, `takes_search`, `gbrain jobs list` and the open threads on an entity card (#12224), plus the admin request log, the calibration drill-down, the abandoned-threads card, pending people promotions, `gbrain core suggest` and `gbrain files list` (#12225).
- On PGLite and Postgres, `list_pages` over several sources returns both pages when two sources hold the same slug with the same `updated_at`. The `next` cursor carries `updated_after_source_id`. (#12224)
- With `search.expansion` on, a query waits at most 10 seconds for the expansion model, then searches the original words. It used to fail after 180 seconds with no results. `GBRAIN_AI_EXPANSION_TIMEOUT_MS` changes the limit. (#12603)
