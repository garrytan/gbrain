---
kind: fix
---
`gbrain post-upgrade` copies files that local storage without a `localPath` kept in `/tmp/gbrain-storage` into the gbrain folder, so a restart that empties `/tmp` no longer takes them. Before, they waited for the next command that writes a stored file. It prints how many it copied and warns about any it could not copy; the old folder is left unchanged.
