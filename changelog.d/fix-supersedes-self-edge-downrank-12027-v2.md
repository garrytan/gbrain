---
important: regression
---
**Keep `supersedes` and `amends` frontmatter links on their historical target pages instead of following retirement redirects back to the newer page, and ignore pre-existing supersede self-edges during search downranking.**

### Fixed
- Kept `supersedes` and `amends` frontmatter resolution on the named retired page across exact slug, rename-alias, directory-hint, global-basename, fuzzy-title, and live-keyword lookups instead of redirecting through `superseded_by` onto the replacement page, while ordinary links such as `related` continue following retirement pointers (Fixes #12027, supersedes #12029; contributed by @Walliiee and @Masashi-Ono0611).
- Filtered out self-edges (`from_page_id <> to_page_id`) in `supersedingPageSlugs` across PGLite, Postgres, and the Rust store so pre-existing corrupt self-edges never halve a current page's search score or mark it superseded.
