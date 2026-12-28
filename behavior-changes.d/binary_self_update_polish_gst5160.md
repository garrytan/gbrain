---
kind: fix
---
Standalone binary self-update via gbrain upgrade now co-locates its swap lock beside the target binary (mount-path independent, shared across distinct HOME paths and read-only HOME environments, with transition locking against older updaters), streams SHA-256 verification in bounded memory, enforces a hard 10-second timeout on installed binary --version probes, and prints exact Homebrew or #stable reinstall recovery instructions when Homebrew owns the binary or a release signing key is rotated or revoked.
