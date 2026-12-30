---
kind: fix
---
`gbrain repair rename-identity` joins a renamed page's old and new records only when nobody reads more of the old page afterwards. If the new page has other readers, the preview and the apply refuse `rename_readers_differ` and change nothing, and the pair's remedy in the sync report, `gbrain sync status --json` and doctor is `--close` with `carry_unavailable: "rename_readers_differ"`. To join the two, give the new page the readers the old one had, sync and preview again; to keep both, restore the old page.
