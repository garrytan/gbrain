---
important: data-loss
---

**Enforce configured `mcp.inline_body_bytes` (capped at the 256 KB safety floor) in large-page write guards and align existing-page `capture` replacements with `put_page` data-loss guards.**

### Fixed

- Computed the active large-page guard threshold as `min(256 KB, mcp.inline_body_bytes)` across both database and config-file settings (falling back cleanly to 256 KB on unset or invalid values) so lowering `mcp.inline_body_bytes` protects windowed pages from silent truncation while raising it never weakens the 256 KB floor (#13050). Contributed by @DaCal90.
- Enforced the active threshold and `expected_revision` requirement before queueing across `put_page` (including mixed-case slugs and forced overwrites without `expected_revision`), `put_pages`, `commit_page_upload`, and `capture`, re-checked both rules on parsed bodies in preparation, and reported the active threshold in `page_shrink_refused` and `revision_required` refusals.
- Aligned existing-page `capture` replacements with `put_page` replacement guards so remote `capture` enforces `timeline_rows_would_be_removed` (with `ask_user` destructive consent via `put_page` and `drop_timeline`), large-page shrink and forced-overwrite checks even when `kind` is passed, empty-body overwrite protection, submitted `readable_by` and canonical `visibility` checks, legacy slug-spelling refusal, summarized tool-call refusal, owner rewrite visibility preservation, and local unsourced cross-source fork refusal (#13051). Contributed by @DaCal90.
