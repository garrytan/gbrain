**Non-owner reads across schema packs, link sources, ontology dimensions, and page history no longer leak private, member-restricted, owner-only, or soft-deleted metadata.**

### Fixed
- `schema_review_orphans` and `schema_stats` now filter pages by the caller's visible sources, scopes, and member access instead of leaking private slugs, custom page types, or `owner_only` source counts.
- `list_link_sources` and `ontology_dimensions` now enforce caller visibility, quarantine eligibility, diary exclusion, and live-page checks so soft-deleted, private, or member-restricted link sources and dimensions never appear to unauthorized callers.
- `get_versions` now filters out versions of soft-deleted or concurrently purged pages for non-owner callers and fails closed under row-level security scope binding.
- Added a deterministic seeded privacy-boundary fuzz test covering publish, export, search, graph, and MCP surfaces for non-owner callers.
