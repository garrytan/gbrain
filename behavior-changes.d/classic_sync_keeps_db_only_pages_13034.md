---
kind: fix
---
On a brain without managed writes, gbrain sync now keeps the pages of folders listed under storage.db_only in gbrain.yml when their files leave Git or the disk, as a managed sync does. While gbrain.yml can't be read as written, it keeps every page whose file is gone and says so; after fixing the file, run gbrain sync --full to delete the pages that aren't database-only.
