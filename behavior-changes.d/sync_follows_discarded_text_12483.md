---
kind: fix
---
If gbrain sync read a file with uncommitted changes and you later discard those changes, for example with git checkout, the next sync brings the page back to the committed text, and brings back a page that went because its file was missing. A page that was changed in the brain since then is left alone. If a file that was never committed is gone, its page stays, and sync names it once so you can delete it. This covers what syncs read from this version on; for older drafts run gbrain sync --full once.
