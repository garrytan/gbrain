---
bump: patch
important: data-loss
---

**Copy and verify the `files` attachment-metadata table during legacy engine migrations (#13091).**

### Fixed
- Copied `files` table rows across PGLite and Postgres in `runMigrateEngine` (`gbrain migrate --to pglite`, Windows `--to postgres`, and `--to postgres` with `migrate.graduation = false`), remapping `page_id` to target live pages by `(source_id, slug)`, coalescing SQL `NULL` metadata to `'{}'::jsonb`, preserving 64-bit `size_bytes` and timestamps, and advancing `files_id_seq` (#13091, contributed by @DaCal90).
- Skipped and counted attachments of soft-deleted pages, and refused the engine switch when attachment read restrictions cannot be proven on the target. For a brain that holds attachments, this includes any enabled `access_members` row (even on an owner-only brain), a multi-member read policy, and page-linked files on a schema older than v285 (#13091).
- Reported refused `files` rows under a dedicated error heading, gated the `config.json` engine switch and projection drain on zero `files` copy failures, guarded files-only targets against accidental overwrite without `--force`, added `files` to the per-table migration summary, and added `files` row-count parity verification in `verifyTarget()` (#13091).
- Refused `gbrain migrate` through the legacy copier, before anything is copied, when the source or target database role is subject to Postgres row-level security. Connect as the role that owns every table or one with `BYPASSRLS`, then run it again (#13091).
