**Hardened standalone binary self-update locking, streaming SHA-256 verification, stale unpack cleanup, release completeness checks, and key-rotation recovery hints.**

<!-- behavior-change: binary_self_update_polish_gst5160 -->

### Fixed
- Co-located the standalone binary swap lock in the canonical target binary directory instead of `~/.gbrain/locks/`, so concurrent updaters with distinct `HOME` environments share one lock and read-only `HOME` environments can still lock safely without symlink traversal.
- Streamed SHA-256 calculation in bounded 512 KiB chunks inside `defaultComputeDigest` and reused computed digests across build-provenance attestation and signed-manifest checks so ~300 MB Linux binaries verify cleanly on 512 MiB hosts.
- Allowed stale stage-directory cleanup to reclaim updater-owned `.gbrain-unpack.*` subdirectories left behind after a `SIGKILL` mid-extract, verifying every entry with `lstatSync` and refusing symlinks, unexpected files, or fresh unpack directories.
- Updated the release workflow completeness check to test `[ -f ]` instead of `[ -s ]` on downloaded `SHA256SUMS` and `.sig` assets and distinguish verification exit code `2` from tooling errors, allowing corrupt 0-byte published assets to trigger repair instead of aborting on download retries.
- Replaced unpinned default-branch Bun reinstall hints on rotated or revoked release signing keys with exact standalone binary reinstall commands targeting the resolved binary prefix alongside a pinned `#stable` Bun alternative, and aligned the pre-swap installed-binary `--version` probe timeout to 10 seconds with explicit timeout reporting.
