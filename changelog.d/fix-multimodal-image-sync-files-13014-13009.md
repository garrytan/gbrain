---
bump: patch
important: data-loss
---

**Protect user attachments and page identity when multimodal image sync imports colliding paths or renames synced images.**

### Fixed
- Guarded image-asset `files` upserts in `importImageFile` so syncing or importing an image at `<page_slug>/<filename>` never steals a `files` row owned by another page, another source, a storage-backend attachment, a git raw upload, or non-object metadata, and excluded repo-only image-import and git `files` rows from post-commit storage-backend blob deletion during page purge (#13014, contributed by @DaCal90).
- Moved renamed multimodal images in place with `updateSlug` and locked `renamedFrom.slug` via `additionalPageKeys` inside managed sync instead of soft-deleting the old image page and creating a new one, preserving `pages.id`, user-uploaded attachments, and page-id or slug rows across subsequent purges, eliminating rename-back `file_drift` holds, and removing only the renamed image's stale repo-asset row (#13009, #13027, contributed by @DaCal90).
