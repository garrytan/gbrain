---
bump: patch
important: data-loss
---

**Prevent sync, sources restore, and managed reclone from deleting user directories after sources set-path or managed rebind.**

<!-- behavior-change: managed_clone_ownership_containment_13013 -->

### Fixed
- Cleared `config.managed_clone` (and stale `gh_managed` / `g_managed` flags) across `gbrain sources set-path`, managed `rebind` (including symlink relocation), `sources add --path` attach, `sources set-path --clear`, setup attach paths, and backup restore quarantine, and stopped stamping `managed_clone` on `sources add --url --clone-dir` targets outside GBrain's managed clones directory (#13013, contributed by @DaCal90).
- Hardened `isOwnedClone`, `recloneIfMissing`, `removeSource`, and managed topology `reclone`/`recovery` with strict canonicalized containment inside `$GBRAIN_HOME/.gbrain/clones/` (rejecting external paths, sibling prefix collisions, `clones/.tmp`, clones root itself, and symlink escapes) so pre-existing upgraded brains carrying `managed_clone` enabled on user directories never delete or overwrite user files, while preserving read-only write guards on external URL clones via `url_clone` (#13013).
