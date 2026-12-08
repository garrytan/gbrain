---
kind: add
---
edit_page now supports heading-scoped section edits (replace, append, prepend, optional occurrence for duplicate headings, and create_if_missing to append a new section before the timeline) alongside edits, plus an optional expect_matches count guard on each edits item for atomic non-overlapping multi-match replacements on both inline and segmented pages. get_page now advertises section on the core and starter MCP surfaces and returns edit_target and duplicate_headings_count over the same shared streaming ATX heading scanner.
