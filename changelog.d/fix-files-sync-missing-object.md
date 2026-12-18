**`gbrain files sync` uploads again a file whose stored object is gone, and `files verify` names commands that store missing files.**

### Fixed
- **`files sync` and missing objects** — `gbrain files sync` skipped a file as unchanged whenever its files row matched, even when the object had been deleted from the bucket or the storage settings pointed at a new, empty one, so the file was never stored again. It now skips a file only while the backend still holds its object, as `gbrain files upload` does. `gbrain files verify` no longer suggests `gbrain files sync --retry-failed`, which `files sync` reads as a directory name; it names `gbrain files sync <dir>`, `gbrain files upload <file> --page <slug>` and `gbrain files upload-raw <file> --page <slug>`.
