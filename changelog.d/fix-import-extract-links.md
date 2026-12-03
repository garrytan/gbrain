<!-- behavior-change: import_extracts_links_gst4895 -->
**Importing Markdown notes with gbrain import now extracts wikilink and frontmatter graph edges automatically and clears doctor pending link extraction lag.**

### Fixed
- Directory imports on both keyless and managed brains now run deterministic link and canonical timeline extraction by default with zero model or embedding keys, populating backlinks and graph traversal immediately and reporting extracted link counts in human and JSON summaries.
- Managed link extraction now guarantees the links_extracted_at stamp clears sub-millisecond updated_at timestamps and watermark skew when deriving freshly imported slugs, and resolves earlier unresolved references across multi-step imports.
- Plain-directory sync now forwards its extraction setting into directory import so plain-directory sources extract links by default while full Git sync keeps its deferred extraction path.
- Small-brain doctor extraction lag reporting now uses the actionable stale count from readExtractionLag so attendance-blocked meetings are not misreported as pending link extraction.
