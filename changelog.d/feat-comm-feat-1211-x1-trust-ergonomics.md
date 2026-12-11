**Added opt-in `refuse_lowering` page-write protection and generalized preview-first `accept-fences` for owner-reviewed pages.**

### Added
- Added opt-in `refuse_lowering` across `put_page`, `edit_page`, `append_page`, and `put_pages` (checked inside the write transaction under the page lock) so curator writes refuse with `trust_lowering_refused` instead of lowering `user_confirmed` or `operator_curated` pages (#10859).
- Generalized preview-first `gbrain transcripts accept-fences` with `--include-reviewed`, `--type`, and `--slug` so owners can clear reviewed legacy conversation pages and email or non-transcript pages (such as Gmail pages with `email-participant` links) strictly bound to `(page_id, fingerprint, content_hash)` and `--expect <plan_hash>` (#11314, #10792).

<!-- behavior-change: trust_ergonomics_refuse_lowering_10859 -->
