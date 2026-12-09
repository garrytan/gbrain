**Add private local storage mode, exclusive conditional uploads, streaming bounded downloads, and paginated metadata listing across storage backends.**

### Added
- Added `privateMode` to `LocalStorage` to enforce `0700` directory permissions, reject world-writable base paths such as `/tmp` or directories with the `0o002` bit set, and perform atomic `0600` exclusive temporary writes with rename publication in both `upload()` and `uploadFile()`.
- Added optional `uploadExclusive()` across `LocalStorage`, `S3Storage`, and `SupabaseStorage` returning typed `StorageAlreadyExistsError` conflicts on collision, including S3 `IfNoneMatch` preconditions with write-nonce read-back verification for S3-compatible providers and Supabase `x-upsert` refusal handling.
- Added optional `downloadBounded()` across `LocalStorage`, `S3Storage`, and `SupabaseStorage` to abort streams and throw `StorageObjectTooLargeError` before buffering objects exceeding `maxBytes`.
- Added optional `listWithMeta()` across `LocalStorage`, `S3Storage`, and `SupabaseStorage` with recursive traversal, full S3 continuation pagination over slash-normalized prefixes, and Supabase nested offset pagination while leaving `list()` unchanged.
- Forwarded `uploadExclusive()`, `downloadBounded()`, and `listWithMeta()` in `prefixedStorage()` with prefix prepending, path-traversal checks, and prefix stripping on returned metadata keys.
