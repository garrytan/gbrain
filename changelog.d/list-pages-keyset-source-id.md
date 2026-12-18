<!-- behavior-change: list_pages_keyset_source_id -->
- `list_pages` keyset paging over several sources returns every page once: the `next` cursor carries `updated_after_source_id`, so two sources' pages that share a slug and an `updated_at` are no longer split by a page boundary with the second one skipped.
