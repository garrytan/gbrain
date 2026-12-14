**Preserve intended local database paths, block archived default sources, and restore idle historical PGLite backups.**

### Fixed

- Changing folders no longer changes which local brain opens. GBrain now saves new database paths as absolute paths (preserving a configured Rust engine when updating `database_path`), refuses older relative or foreign-OS paths before opening or creating a database, and keeps your saved PGLite path when re-running `gbrain init --pglite` unless you pass `--path`.
- `gbrain sources default`, `gbrain config set sources.default`, and `gbrain sources attach` now refuse archived sources without changing the current selection, and archiving the active default emits an explicit warning without silently changing or restoring it.
- Idle PGLite backups from older schemas can now be restored and upgraded cleanly; when an archived schema lacks tables or columns needed to cancel pending work or replay purges, restore stops before publication and explains what is missing.

<!-- behavior-change: relative_database_path_refusal_gst6625 -->
