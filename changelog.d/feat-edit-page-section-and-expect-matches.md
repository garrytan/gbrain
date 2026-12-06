<!-- behavior-change: edit_page_section_and_expect_matches -->
**Added heading-scoped section edits and an exact match-count guard to edit_page, and exposed get_page section reads on the starter MCP surface.**

### Added
- Heading-scoped `section` edits on `edit_page` (`replace`, `append`, `prepend`, 1-based `occurrence` for duplicate headings, and `create_if_missing` before the timeline) working on both inline and streaming segmented pages, refusing `protected_fence_in_section` when a target section holds a takes or facts fence.
- Optional `expect_matches` count guard (1 to 100) on `edit_page` `edits` items (callable on starter via the reviewed nested-parameter allowance) that replaces non-overlapping matches atomically, stops scanning at `expect_matches + 1`, and enforces explicit scan-work and byte-growth ceilings.
- Starter-visible `get_page` `section` reads over the shared streaming UTF-8 heading scanner, returning `edit_target` and `duplicate_headings_count` for read/write symmetry.
