**Add off-by-default single-page inline fast-import, three-way Git HEAD fencing, and bounded retryable waits for transient uncommitted local edits.**

### Fixed
- Added a deterministic three-way drift classifier and switch-gated `fast_import_head` single-page import path (`persistence.fast_import_ahead`, off by default) that imports clean committed Git `HEAD` changes before re-preparing the caller without rewriting disk files, clearing sync holds, or suppressing embeddings.
- Added switch-gated matched-file `HEAD` pinning (`persistence.three_way_head_fence`, off by default) across `git-door` and `effect-git` so stale worktree reverts and concurrent `HEAD` moves fail closed instead of clobbering newer commits.
- Added owner-host bounded probing and durable 120-second retryable waits (`persistence.uncommitted_precheck`, off by default) that emit `not_admitted: true` and `retryable: true` across CLI, local IPC, and remote MCP while degrading continuously dirty files cleanly to non-retryable `uncommitted_local_edit`.
- Fixed opt-in local-edit adoption (`persistence.adopt_local_edits`) to accept `uncommitted_local_edit`, cover `append_page`, handle files committed during the quiet window, and thread preparation clocks into unpublished failures.
- Aligned `pending_import` remember refusal prose with authoritative replay eligibility, fixed `terminal-classify` origin routing and `fast_import_head` diagnostics, and added a 64 KiB CLI `--pages` safety cap to prevent OS argument-length errors.
