---
kind: default
---
File storage with `backend: local` and no `localPath` now keeps files in the `storage` folder inside the gbrain folder (usually `~/.gbrain/storage`) instead of `/tmp/gbrain-storage`, which many systems empty on a restart. The first command that opens the storage copies over the files that are still in the old folder and leaves that folder as it is; you can delete it once `gbrain doctor` reports no missing stored files. Deleting a file removes it from both. Nothing changes when your config sets `localPath`.
