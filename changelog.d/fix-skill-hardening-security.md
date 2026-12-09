---
important: security
---

**Hardened bundled skill runbooks for company brain export, article enrichment, webhook ingestion, cold-start imports, and PDF rendering while keeping all calibrated routing prefixes byte-identical.**

### Fixed
- Replaced the shared `brainify-current.env` pointer in `skills/company-brainify/SKILL.md` and `HISTORY-PURGE.md` with a run-specific `BRAINIFY_RUN_ENV` path and bound the run env path, review manifest digest, and team repository URL into the Phase 5 approval check before pushing.
- Verified that `sources/articles` and `media/articles` resolve strictly inside `BRAIN_DIR` before reading or writing pages in `skills/article-enrichment/SKILL.md`.
- Hardened `safeHttpUrl` and `safeFenceBody` in `skills/webhook-transforms/hardening.md` to reject credential-bearing URLs, drop query strings and fragments from persisted webhook URLs, and reject over-limit bodies with HTTP 413 instead of truncating at 8 KB.
- Hardened `skills/webhook-transforms/RUNNER.md` to pass deterministic per-delivery `--request-id` values and pinned dates on `timeline-add`, keep pending continuation records through post-put sync, serialize stale-lock takeover with inode verification, preserve pending files on transient I/O errors while quarantining corrupt JSON via `archiveReplay`, apply bounded exponential backoff on reconcile retries, and catch sync and async `ingest()` errors as HTTP 503.
- Updated `skills/cold-start/hardening.md` to parse Claude `chat_messages` exports alongside `messages` and `mapping`, fail loudly on unrecognized conversation schemas, skip `STATUS:CANCELLED` calendar events, and reconcile `RECURRENCE-ID` overrides by `UID`.
- Mapped Unicode checklist indicators to ASCII `[x]` and `[ ]` before pictograph cleanup in `skills/brain-pdf/SKILL.md`.
