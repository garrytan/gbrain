**`list_pages`'s description no longer gives truncated listings a continuation that re-reads the first page under the default sort.**

### Fixed
- The `list_pages` tool description told agents to continue any truncated listing with `updated_after` + `updated_after_slug` from the last row. That cursor only pages `sort=updated_asc`; under the default sort it returns the first page again, so an agent stopped after 20 of 60 pages and took the listing as complete. The description now says to follow the truncation notice, and names that cursor for `sort=updated_asc` only.

<!-- public-surface: no-behavior-change: tool description text only; list_pages results and its truncation notice are unchanged -->
