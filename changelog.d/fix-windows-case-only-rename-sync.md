---
bump: patch
---

### Fixed

- On Windows, renaming a note by letter case only (`notes/foo-bar.md` to `notes/Foo-Bar.md`) no longer holds the page for a manual reconcile. Sync now applies the rename and keeps the page, as it already did on Linux and macOS. Any other page or path at that spelling is still refused. Contributed by @Barack-zero-to-one.

<!-- behavior-change: windows_case_only_rename_sync -->
