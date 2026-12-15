**Frontmatter `supersedes` and `superseded_by` fields now create deterministic `supersedes` links by default on every page type without requiring a custom schema pack.**

<!-- behavior-change: frontmatter_supersedes_links_gst6937 -->

### Added
- Default `FRONTMATTER_LINK_MAP` now maps `supersedes` (outgoing, newer page to older page) and `superseded_by` (incoming, newer page to older page, stamped with the declaring page as `origin_page_id`) on every page type using exact same-source slug resolution without retirement redirection or fuzzy fallback.
- Schema packs that declare `superseded_by` under `link_type` `supersedes` now inherit the incoming direction instead of inverting the edge.
- Self-supersession, cross-source supersession (even on federated sources or with `link_resolution.cross_source` enabled), and references from broader-audience origins to private, reader-restricted, or folder-restricted targets now fail closed across link preparation, reconciliation, and derived-link publication.
