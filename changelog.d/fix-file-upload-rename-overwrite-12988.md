---
bump: patch
important: data-loss
---

**Prevent silent attachment overwrites and row takeovers when uploading a reused filename after a page rename or soft delete.**

### Fixed

- Added a shared ownership guard (`src/core/engine-sql/file-upload-guard.ts`) used by `file_upload`, `gbrain files upload`, and `gbrain files upload-raw` (both cloud and git-storage lanes) that refuses uploads targeting a `storage_path` owned by another page, another source, or a soft-deleted 72h-recoverable page before modifying storage, disk files, `.redirect.yaml` pointers, or the `files` table.
- Blocked identical-bytes row stealing and false `already_exists` responses across `file_upload`, `gbrain files upload`, and `gbrain files upload-raw` (including explicit `--source` targets) while preserving legitimate same-page re-uploads and replacements.
- Enforced exclusive create-if-absent writes (`exclusive: true` on local, S3, and Supabase storage adapters, plus hardlink-based atomic exclusive copy in `atomicCopyFileSync`) for keys not already owned by the target page, backed by a conditional `ON CONFLICT (storage_path) DO UPDATE ... WHERE` guard so concurrent uploads cannot clobber another page's bytes or steal its row.
- Added dual-backend PGLite and Postgres regression coverage across `file_upload`, `gbrain files upload`, `gbrain files upload-raw`, soft-deleted pages, identical-bytes uploads, and concurrent exclusive writes (#12988).
