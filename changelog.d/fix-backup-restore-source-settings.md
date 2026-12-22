---
important: security
---
<!-- behavior-change: backup_restore_source_settings -->
**A restored backup keeps each source's `owner_only` setting.**

### Fixed
- `gbrain backup restore` keeps `owner_only` on every source it detaches, iMessage and Apple Contacts sources included, and keeps an `extract_atoms` opt-out. Releases up to v0.60.881.0 dropped both. The detached connector still stays off, on PGLite and on the Rust engine.

### Do this if you restored a backup with an earlier release
- Give nobody more access to that brain until its ownership and permissions have been checked independently. This release doesn't repair a brain that was already restored.
