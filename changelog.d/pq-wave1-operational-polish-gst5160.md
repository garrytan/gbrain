**Hardened standalone binary self-update locking, streaming SHA-256 verification, stale unpack cleanup, release completeness checks, and key-rotation recovery hints.**

<!-- behavior-change: binary_self_update_polish_gst5160 -->

### Fixed
- Co-located the standalone binary swap lock in the canonical target binary directory keyed by target filename (mount-path independent), pre-creating `0660` locks inside group-writable non-sticky prefixes, reporting the exact lock path and owning UID on `EACCES`/`EPERM`, coordinating with the legacy `~/.gbrain/locks/` path during rollout while skipping it cleanly on read-only `HOME` environments, and removing the lock file on `install.sh --uninstall`.
- Streamed SHA-256 calculation in bounded 512 KiB chunks inside `defaultComputeDigest` and reused computed digests across build-provenance attestation and signed-manifest checks so ~300 MB Linux binaries verify cleanly on 512 MiB hosts.
- Allowed stale stage-directory cleanup to reclaim updater-owned `.gbrain-unpack.*` subdirectories left behind after a `SIGKILL` mid-extract when the binary directory, staging directory, and unpack entries are owner-confined and not group- or world-writable, refusing symlinks, unexpected files, or fresh unpack directories.
- Hardened the release workflow completeness check with strict `jq` payload validation, API `size`/`digest` verification on downloaded `SHA256SUMS` and `.sig` files so transient CDN errors retry and abort while genuinely corrupt or 0-byte published metadata exits `2` to trigger repair.
- Replaced unpinned default-branch Bun reinstall hints on rotated or revoked release signing keys with `#stable` reinstall instructions (bootstrapping trust before any `--channel alpha` re-run and handling non-canonical binary filenames explicitly), added Homebrew recovery messaging on `--channel stable`, and enforced a hard `SIGKILL` 10-second timeout on `--version` probes with a 15-second default swap lock wait.
