---
kind: fix
---
Standalone binary self-update via gbrain upgrade exits with code 1 across all failure paths including managed_by_homebrew, fetch_failed, download_failed, integrity and signature failures, smoke_failed, and replace_failed, co-locates its swap lock beside the target binary so updates work across distinct HOME paths and read-only HOME environments, streams SHA-256 verification in bounded memory, and prints exact install-path recovery instructions when a release signing key is rotated or revoked.
