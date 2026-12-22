---
kind: fix
---
gbrain sync on a source without managed persistence now takes back uncommitted changes it imported once you discard them: the committed text returns, a restored file gets its page back, a discarded rename moves its page back, and the page of a removed untracked file is soft-deleted (gbrain restore brings it back within 72 hours). It remembers only what syncs import from this release on. A page that was there before gbrain wrote its uncommitted file (a sync --full re-export, a saved idea) stays when that file is lost. If an earlier sync left discarded text in a page, run gbrain sync --full --source <id> once. That run also writes back the file of an untracked page you deleted earlier; to remove such a page, commit the file, then delete it in a second commit and sync.
