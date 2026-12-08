---
kind: fix
---
On a Git older than 2.45 (Ubuntu 24.04 ships 2.43), gbrain sync in a partial clone that never fetched a file's contents now holds that file as git_object_missing, naming the partial clone and the git command that fetches it, the same as on a newer Git. Before, every such file was held as page_write_failed with a raw git error, and the advice to fetch the object was missing. Nothing is fetched on either Git version.
