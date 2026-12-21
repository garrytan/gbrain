---
important: data-loss
---
<!-- behavior-change: timeline_omission_destructive_consent_13006 -->
**Require explicit user confirmation for destructive drop_timeline retries on timeline_rows_would_be_removed refusals.**

### Fixed
- Marked the `fix.then` retry on `timeline_rows_would_be_removed` refusals with destructive consent and `ask_user`, added a concrete `user_message` naming the affected row count and date range without exposing timeline text, and pinned `expected_revision` (falling back to `inputs` when unavailable) so agents never auto-run `drop_timeline` deletes and post-approval retries do not fail with `revision_required`. Contributed by @DaCal90 and @Masashi-Ono0611.
- Persisted bounded `timeline_rows_would_be_removed` metadata (count, date bounds, and optional revision UUID with zero user content) across preparation-time refusals in `coordinator.ts` and restored the full `ask_user` fix in `service.ts` for concurrent `put_page` and `put_pages` races as well as legacy receipts.
