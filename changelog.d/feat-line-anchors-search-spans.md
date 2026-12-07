**Added `slug#line=N[-M]` deep links on `get_page` and authorized delivery-time `line_start`/`line_end` coordinates on expanded search results.**

### Added
- `get_page` now accepts `slug#line=N` (centered window of 20 lines each side with `focus_line`) and `slug#line=N-M` (exact inclusive range up to 500 lines) across `starter`, `core`, `full` MCP surfaces and the CLI without adding any new MCP parameters.
- Exact literal slugs containing `#line=` resolve first under caller visibility rules before anchor stripping, conflicting selectors and historical modes are refused with `invalid_params`, and past-EOF anchors return `revision`, `source_id`, and a clear past-EOF notice.
- Expanded `search`, `query`, and `assemble_evidence` rows now compute 1-based `line_start` and `line_end` at delivery time from the caller's authorized read projection on both inline and segmented pages (primary verified hit range on disjoint multi-run blocks, omitted on unexpanded chunks, fallbacks, unverified anchors, or redacted blocks), preserved in lean rows and rendered as `slug#line=N[-M]` in CLI search output.

<!-- behavior-change: get_page_line_anchors_and_search_line_spans -->
