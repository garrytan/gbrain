---
important: security
---
<!-- behavior-change: backup_restore_source_settings -->
**A restored backup keeps each source's `owner_only` setting.**

### Fixed
- `gbrain backup restore` keeps `owner_only` on every source it detaches, iMessage and Apple Contacts sources included, and keeps an `extract_atoms` opt-out. Releases up to v0.60.881.0 dropped both. Before this fix, anyone else with access to the restored brain could read those pages. The detached connector still stays off, on PGLite and on the Rust engine.
- `gbrain sources add` with an id that is already taken no longer suggests removing the source first, which deletes its pages.

### Do this if you restored a backup with an earlier release
- Check which sources should be owner-only and close them again before anyone else gets access. Pages made from those sources in the meantime may still be open to others; a command to find and close them will follow. This release doesn't change a brain that was already restored.
- To see which sources were owner-only, run `gbrain config get restore.<restore_id>.detached_execution`; the id is in `.gbrain/restore-detached.json`, and iMessage sources always count. On a brain restored more than once, that shows only the latest restore.
- To close a folder of such a source, run `gbrain access rule add --prefix <folder>/ --readers <owner> --source <id> --yes`, where `<owner>` is your own member id. It may not close every page made from that source, and it doesn't work on the Rust engine.
