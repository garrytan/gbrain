**`file_upload` no longer deletes the attachment it was replacing when recording the new version fails.**

### Fixed
- **`file_upload` rollback** — Uploading a new version of an attachment a page already has overwrites the stored object, then updates the files row; when that row write failed, the rollback deleted the object, so the page kept a row describing the old bytes while the backend held neither version (`file_url`: "no object ... re-upload it"). The rollback now deletes only an object the upload created; a replaced attachment keeps the new bytes, which the next successful upload records.
