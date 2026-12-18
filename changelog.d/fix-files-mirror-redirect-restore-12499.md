---
important: data-loss
---

**`gbrain files mirror`, `redirect`, and `restore` now isolate folder keys and verify SHA-256 digests before overwriting or deleting files.**

### Fixed
- **Prevent basename collisions and unverified deletes in `files mirror`, `redirect`, and `restore` (#12499)** — `files mirror` now stores objects under collision-safe folder-scoped prefixes recorded in `.supabase` and refuses to overwrite remote objects with differing SHA-256 hashes; `files redirect` verifies the remote object's SHA-256 before unlinking local originals, uses the configured storage backend scheme in pointer targets, and enforces managed-worktree write guards before mutating disk; `files restore` verifies downloaded bytes against the recorded breadcrumb SHA-256 before writing or removing pointers while remaining backward-compatible with legacy `.redirect.yaml` and `.redirect` files. Contributed by @DaCal90.
