---
important: data-loss
---
**File commands use the storage of the brain you name.**

### Fixed
- File storage is a setting of a computer's main brain. When you name a mounted brain, `gbrain files upload`, `sync`, `mirror`, `redirect`, `restore`, `signed-url` and the cloud path of `upload-raw` now stop before anything is uploaded, recorded or removed, and so do the `file_upload` and `file_url` tools. A small file that `upload-raw` keeps next to its page still works.
- Purging a page from a mounted brain leaves storage alone and lists the attachment under `blobs_remaining`.
<!-- behavior-change: file_storage_of_named_brain -->
