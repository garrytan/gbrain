---
bump: patch
---

<!-- behavior-change: reference_libraries_gblib289767 -->

**Add portable Brain-Host Reference Libraries core with read-only B2/S3/local adapters, crash-safe FTS5 indexing, cold HTTP 206 cit:v1 reopening, live revocation, and remember promotion guards.**

### Added
- Extend `StorageBackend`, `S3Storage`, `LocalStorage`, and `prefixedStorage` with `headMeta`, strict HTTP 206 `downloadRange`, and `downloadStream` primitives plus SigV4 secret redaction patterns.
- Add schema migration `v360-libraries.ts` (`libraries`, `library_grants`, `library_session_taint` with RLS and single-source SQL in `src/core/engine-sql/libraries.ts`), registered in deletion and graduation inventories.
- An upgrade or fresh install stops before changing anything when the database already has another application's `libraries`, `library_grants` or `library_session_taint` table, and names the table and the command that moves it (#13148).
- Add read-only archive storage guard, portable manifest validation and synthesis, percent-escaped content-addressed `cit:v1` citations, built-in `newspaper-ocr-v1` and `wiki-revision-v1` adapters, and scrubbed-env NDJSON subprocess IPC for third-party adapters.
- Add crash-safe per-snapshot external-content SQLite FTS5 indexing with framed Range resume, prefix-verified replay for unframed streams, disconnect-epoch local cache and snapshot purge on reattach, hard egress and decompression circuit breakers, `SIGKILL`-able search preemption, and bounded LRU slice caching with verified HTTP 206 cold reopening.
- Wire `library_list` and `library_cite` into the `starter` and `full` MCP surfaces, enrich `query`, `search`, and `recall` with model-visible grouped `library_evidence` and `max_chars` budgeting, and add `gbrain library` CLI, consent-gated `gbrain doctor` libraries check, `skills/archive-to-library/SKILL.md`, and `docs/guides/libraries.md`.
- Check who is asking again right before archive text goes out, grant bearer tokens by their id instead of their name, and require a grant when an owner's connection is limited to part of the brain: `gbrain library grant <slug> member:<owner>` for every such connection, or `client:<id>` for one.
- Enforce live cross-process grant and disconnect revocation, room access markings, eval-capture exclusion, and pre-unquote `remember` library-promotion guards while cross-surface personal-memory session taint scrubbing across hooks, ContextEngine, dream, and conversation archiving ships in immediate follow-up PR 2.
