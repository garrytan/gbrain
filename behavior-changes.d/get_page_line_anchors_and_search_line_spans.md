---
kind: add
---
get_page now accepts slug#line=N (a centered 20-line window each side with focus_line) and slug#line=N-M (exact inclusive line range up to 500 lines) on the CLI and all MCP surfaces without adding new MCP parameters. Exact literal slugs containing #line= resolve first under caller visibility rules, conflicting selectors or historical modes return invalid_params, and past-EOF anchors return revision, source_id, and a clear past-EOF notice. Expanded search, query, and assemble_evidence rows now include 1-based line_start and line_end computed at delivery time from the caller's authorized read projection on both inline and segmented pages, preserved in lean rows and rendered as slug#line=N[-M] in CLI search output.
