**Add migration v358 expanding `page_extraction_state` for durable derived-state coverage and protecting uncovered write-receipt authority snapshots from compaction.**

### Added
- Migration `v358` expands `page_extraction_state` for durable coverage tracking across facts, embeddings, search indexes, links, and summaries, seeds idle inline `facts_backstop` rows via cryptographic UTF-8 SHA-256 content matching, switches `setExtractionReceipt(null)` to non-destructive column clearing, and aligns write-receipt compaction guards across all five compaction, housekeeping, and repair surfaces.
