**`gbrain doctor` no longer reports the images of deleted pages as missing from disk.**

### Fixed
- **`image_assets` and deleted pages** — Sync soft-deletes an image's page when the image is removed from the brain repo, and when it is renamed (the image is published as a new page at the new slug), and the old files row stays with the deleted page until the purge. The `image_assets` check counted those rows, so after an image was renamed or deleted `gbrain doctor` warned that it was missing from disk and said to restore it from git or delete its page, a page that was already deleted, until the purge ran. The check now leaves out the rows of soft-deleted pages; images of live pages, and rows with no page, are checked as before.
