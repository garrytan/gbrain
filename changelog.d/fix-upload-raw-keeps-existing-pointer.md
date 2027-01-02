**`gbrain files upload-raw` no longer writes its pointer over a file that is already there.**

### Fixed
- When a file named `<file>.redirect.yaml` already sits next to the file you upload and is not gbrain's pointer to that same upload (a note of your own, a pointer to another stored file, a folder), `upload-raw` now stops with `invalid_params`, names the file, and uploads nothing. Before, it replaced that file without a copy and reported success. Uploading the same file again, and `--no-pointer`, work as before (#13692).
