---
bump: patch
important: data-loss
---
**You can get back the text an older version of gbrain changed in your notes.**

Before v0.60.883.0, `gbrain sync` and `gbrain import` rewrote each note they read (#13398). The brain still holds the text from before.

### Added
- `gbrain repair import-originals --source <id>` lists the notes that differ from the text an import had read. With `--out <new-folder>` it also writes those texts there, byte for byte where it can prove it. It never changes a note or overwrites a file. The brain keeps the texts for 30 days after the import, or 7 days when its write journal is large. The steps are in [Text an older version changed](docs/guides/multi-source-brains.md#text-an-older-version-changed).

<!-- behavior-change: repair_import_originals_13398 -->

Reported by @DaCal90.
