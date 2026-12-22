---
important: security
---
<!-- behavior-change: backup_restore_source_settings -->
**A restored backup keeps each source's `owner_only` setting.**

### Added
- `gbrain sources set-owner-only <id> <on|off>` keeps a source's pages, and pages made from them, to the brain owner. `--dry-run` previews the change, and `off` needs `--yes`.

### Fixed
- `gbrain backup restore` keeps `owner_only` on every source it detaches, iMessage and Apple Contacts sources included, and keeps an `extract_atoms` opt-out. Releases up to v0.60.881.0 dropped both. The detached connector still stays off, on PGLite and on the Rust engine.

### Do this if you restored a backup with an earlier release
- Check which sources should be owner-only and set that again before anyone else gets access. Pages made from those sources in the meantime may still be open to others; a command to find and close them will follow. This release doesn't change a brain that was already restored.
- To see which sources were owner-only, run `gbrain config get restore.<restore_id>.detached_execution`; the id is in `.gbrain/restore-detached.json`, and iMessage sources always count. To set one again, run `gbrain sources set-owner-only <id> on`.
