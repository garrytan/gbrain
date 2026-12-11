**Ten community-reported fixes across sync, source management, storage restore, Google connectors, markdown parsing, filesystem identity, and persistence recovery.**

<!-- behavior-change: sync_reports_withheld_deletes -->

### Fixed
- Google loop extraction now loads existing thread loops once per thread and marks previously open loops that no longer appear in a re-extracted thread as dropped and superseded instead of leaving stale loops open.
- Google API HTTP requests now retry transient 5xx responses and socket network failures with exponential backoff while continuing to reject redirects and failing immediately on non-transient 4xx errors.
- Multi-account Google BYO OAuth now retains each issuing client record in the credential vault across account additions, pins legacy single-client grants to their issuing client, refuses ambiguous unbound refreshes, and preserves every selected account's issuing client across credential export and import.
- Storage status and restore-only export now skip never-filed derived pages alongside normal export, avoiding false unfiled counts and missing-file warnings.
- Managed sync now surfaces withheld bulk deletes with a one-line notice in human output and a structured `deletes_withheld` object on `--json` envelopes across first trips, repeated idle runs, and watch-mode transitions.
- Adding a source with `--dry-run` now resolves canonical physical paths to report `worktree_path`, `manifest_scope`, and nested overlap warnings in the preview output without writing files.
- Managed sync of non-markdown code files now skips redundant versioned writes when the canonical page body, title, and metadata are unchanged, preventing duplicate history rows while still writing changed files and clearing unresolved failures.
- Filesystem device and inode identity comparisons in `publish`, `repair`, shared-skill receipts, and company-brain policy now use lossless 64-bit `BigInt` stats instead of truncating large IDs through IEEE 754 numbers.
- Markdown title inference in both full-body parsing and streaming body scans now tracks CommonMark nested code fences by fence character and length so headings inside outer fences are never picked as page titles.
- Persistence recovery cleanup now retries transient database lock contention and post-commit publication deadlines inside the recovery clear transaction while holding the worktree lock, avoiding false unresolved-recovery states.
