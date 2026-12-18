---
important: data-loss
---
**Preserve trailing empty timeline sentinels across segmented Markdown exports and views (#12319).**

### Fixed
- Emitted the trailing empty `<!-- timeline -->` sentinel from `segmentedExportMarkdown`, `segmentedMarkdownDocument`, `get_page` markdown windows, `streamSegmentedGet`, and `splicedPageFile` whenever a segmented page has a bare dated `## Timeline` or `## History` section in compiled truth and an empty timeline.
- Prevented managed write-through operations such as `add_tag`, `remove_tag`, `edit_page`, and `append_page` on large segmented pages from losing the sentinel and locking out follow-up writes with `source_changed`.
- Added a shared streaming `StreamedTruthSentinelTracker` with per-engine LRU memoization so paginated markdown views stay linear without trusting stale pre-upgrade `page_view_digests` sizes.
