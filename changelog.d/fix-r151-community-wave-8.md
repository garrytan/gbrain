**Fix thin-client upgrade migration wedges, overlong macOS tombstone purges, and cross-entity duplicate memory saves.**

### Fixed
- Skip local database migrations during `gbrain upgrade` and `gbrain post-upgrade` on thin-client installs without writing `partial` or `complete` ledger rows, recover stale `v0.60.31` partial or wedged ledger entries via a `retry` marker so a later host conversion still runs the backfill, and stop printing local-only recovery commands refused on thin clients (#11409, supersedes #11412, contributed by @exGeni and @Masashi-Ono0611).
- Allow `gbrain pages purge-deleted --yes` to purge already-absent tombstones whose recorded filename exceeds 255 UTF-8 bytes on macOS APFS while keeping worktree confinement strict and fail-closed for escapes, symlinks, and files still on disk (#11404, contributed by @FacelessMen-LT).
- Add concise lookup-before-save guidance to ambient writeback instructions and emit a non-blocking `cross_entity_duplicate` info notice when `remember` saves a fact matching or near-identical to an active claim on another entity in the same source (#11411, contributed by @exGeni).
