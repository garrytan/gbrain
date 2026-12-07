**Sync in a partial clone now names the missing file contents on Git older than 2.45, instead of a raw git error.**

<!-- behavior-change: sync_partial_clone_old_git_2331 -->

### Fixed
- On Git 2.43 (the Ubuntu 24.04 default), a managed sync in a blobless or treeless clone held every file it could not read as `page_write_failed` with a raw `could not fetch ... from promisor remote` error. The file list now falls back to a listing without sizes when the older Git refuses the sized one, so those files are held as `git_object_missing` with the fetch advice, as on newer Git. A new test runs the same sync under a stand-in for the older Git, so CI covers it on any Git version.
