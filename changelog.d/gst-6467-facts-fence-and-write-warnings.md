<!-- public-surface: no-behavior-change: tightened remember tool description wording only; no tool, flag, parameter, config key, or exit code changed -->
**Keep server-managed facts intact on remote prose updates, return bloat warnings on oversized writes, and tighten remember guidance against no-change meta-facts and stale values.**

### Fixed
- Remote `put_page` and `put_pages` prose updates that omit `## Facts` now keep the stored facts fence intact across world, private, and restricted-origin rows without creating a `fence_absent` hold or expiring world rows, while revision-bound edits, empty-fence retirements, and malformed-fence validation continue to work as before and stale forced fences refuse with `revision_conflict`.
- Committed page writes that cross content-sanity thresholds now include structured `content_warning` metadata in write receipts and emit a muteable `page_content_warning` info notice across `put_page`, `put_pages`, `append_page`, `edit_page`, and streamed uploads.
- Tightened `remember` tool and ambient writeback guidance to skip no-change or negative meta-facts and to record only the updated current claim when passing `replaces`.
