**Standalone binary updates now support offline post-quantum ML-DSA-65 release signatures alongside Sigstore provenance.**

<!-- behavior-change: binary_self_update_exit_and_downgrade_gst5003 -->

### Added
- Release builds now generate a canonical `SHA256SUMS` manifest covering all release artifacts and sign it with Bun's built-in FIPS 204 `ML-DSA-65` inside a master-restricted signing job once a release key is provisioned and pinned.
- Added `scripts/release-keygen-mldsa65.ts` and `scripts/release-sign-mldsa65.ts` for key generation, offline key-rotation endorsements, deterministic manifest signing, and pre-upload / published-release verification with zero new npm dependencies.
- Added an offline `ML-DSA-65` verifier, endorsement chain resolver, and pinned keyring in binary self-update that validates signed manifests, tag bindings, archive hashes before extraction, and extracted binary hashes before execution, while preserving Sigstore fallback for historical pre-enforcement tags.
- Added provisioning, rotation, and revocation steps in `docs/RELEASING.md`.

### Security
- Binary self-update now stages downloads in private `0700` directories with exclusive `0600` file creation, serializes the final version check and swap under an interprocess lock, enforces download size caps, checks exact `--version` tokens instead of substrings, and rejects mismatched or downgraded tags before downloading assets.
