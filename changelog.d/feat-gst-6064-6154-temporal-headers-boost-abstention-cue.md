**Add content-derived date headers and deterministic calendar-date search boost, plus a concise turn-context verification and abstention cue.**

### Added
- Surface validated content-derived dates and titles (`event_date`, `date`, `published`, `filename`, and authored frontmatter `created`) across CLI search/query/recall output, MCP `recall` page rows, and temporal reranker document headers while ignoring row-timestamp `fallback` dates (GST-6064).
- Add deterministic zero-LLM calendar-date and seasonal-window query parsing, rescue arm, and bounded ranking boost against `effective_date` and page titles across keyless, vector-fallback, hybrid, and reranked retrieval paths (GST-6064).
- Append a concise one-line entity/scope verification and explicit abstention cue to `tail_ephemeral` and proactive turn context while preserving frozen prompt-cache prefixes and historical folded messages (GST-6154).
