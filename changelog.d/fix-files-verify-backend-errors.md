**`gbrain files verify` stops with the storage backend's error instead of reporting every file missing when the backend fails.**

### Fixed
- **`files verify` and a failing backend** — `gbrain files verify` treated any error from the storage backend's existence check as "not there", so a backend that refused the credentials or an endpoint that did not answer made every file `MISSING (not in storage backend)`, followed by `VERIFY FAILED`. It now stops at the first such error, names the object it was checking and the error (with the HTTP status for S3), says that no file was reported missing, and exits 1, as the `file_verify` operation reports `store_unavailable` rather than a missing file. An object the backend reports absent is still `MISSING`.
