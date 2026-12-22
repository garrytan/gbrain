---
important: data-loss
---
**Close four attachment ownership guard and fallback gaps across `gbrain files sync`, non-hardlink filesystems, S3 stores without `If-None-Match`, and orphan object re-uploads (#13149).**

### Fixed
- Guarded `gbrain files sync` with the shared attachment ownership check, exclusive create-only upload, conditional `ON CONFLICT` upsert, source-aware page resolution, and non-zero exit status on conflicts so syncing a directory never overwrites a renamed or soft-deleted page's attachment.
- Added an `O_CREAT | O_EXCL | O_NOFOLLOW` create-only fallback in `LocalStorage.uploadFile(exclusive)` and `atomicCopyFileSync(exclusive)` when `link(2)` hard links are unsupported (`EPERM`, `ENOTSUP`, `ENOSYS`, `EOPNOTSUPP`), preserving overwrite protection and leaving no staging files behind.
- Added a safe fallback in `S3Storage` single-part and multipart exclusive uploads when a store rejects `If-None-Match` with `501 NotImplemented`, retrying without the header only after `HeadObject` confirms 404 absence and verifying read-back while failing closed on `403 Forbidden`.
- Allowed `file_upload`, `gbrain files upload`, `gbrain files upload-raw` (cloud and git-storage lanes), and `gbrain files sync` to adopt an untracked orphan object whose bytes match the uploaded file's exact size and SHA-256 hash without overwriting or deleting it on database errors, while continuing to refuse mismatched bytes.
