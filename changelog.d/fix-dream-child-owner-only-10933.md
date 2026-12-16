**Dream synthesis no longer fails every night with `page_not_found` when a local child writes under an owner-only folder rule, and owner-only outputs no longer leak into shared dream summaries.**

### Fixed
- Authorize verified anonymous local dream-child `put_page` outputs under the live local CLI maintenance writer when owner-only folder rules hide the newly created page from the child's own `remote` authority, recovering pre-existing wedged outputs on the next nightly run without manual database edits (#10933, reported by @samvenning-uk and @helsinglight).
- Keep live `mcp.stdio_member` bindings, stamped `stdioMember` requests, delegated or remote non-owner callers, and revoked local stdio writers fail-closed, and keep `submit_job`-scoped local CLI maintenance writers working on both public and owner-only pages.
- Exclude non-public and owner-only finalized outputs from the shared unlabeled `dream-cycle-summaries/<date>` page so neither their slugs nor their synthesis counts are exposed, skipping the summary write when no summary-eligible public outputs remain so an existing same-day summary is never overwritten with zero pages.
