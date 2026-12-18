**`gbrain files restore` no longer writes the stored copy over a local file that holds other bytes.**

### Fixed
- **`files restore` keeps a newer local file** — When a file already stands at a pointer's original path and its bytes differ from the stored copy (a new version saved after `files redirect`, or an `upload-raw` original edited after its upload), `gbrain files restore` now keeps that file and its `.redirect.yaml` pointer and reports it as failed, naming the stored copy, instead of overwriting it with the older bytes and printing `Restored`.
