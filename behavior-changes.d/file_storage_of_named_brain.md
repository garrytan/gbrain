---
kind: breaking
exception: data-loss
---
File commands use the storage of the brain you name. File storage is set up for a computer's main brain, and a mounted brain has none of its own, so gbrain files upload, sync, mirror, redirect, restore and signed-url, the cloud path of upload-raw, and the file_upload and file_url tools stop with storage_error when you name a mounted brain, before anything is uploaded, recorded or removed. Purging a page from a mounted brain leaves storage alone and lists the attachment under blobs_remaining. A running gbrain serve stays on the brain it started for, so restart it after changing a .gbrain-mount file. With one brain nothing changes. If you uploaded files for a mounted brain before, they are in the main brain's storage under the same path, and nothing moves or deletes them.
