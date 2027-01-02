---
kind: fix
---
gbrain delete <slug> --purge and gbrain pages kept erase now delete only the stored files that were attached to the page with gbrain files upload or the file_upload tool. A file that files sync, files upload-raw or files redirect stored from your notes folder stays, because it may be the only copy. A file stored before this version stays too, because GBrain can't tell. The answer names each file it kept and exits 19 with incomplete_reason stored_file_kept, unless something more urgent is left. To delete such a file for good, run gbrain files remove <storage-path>. Until you do, its path in the file storage stays taken.
