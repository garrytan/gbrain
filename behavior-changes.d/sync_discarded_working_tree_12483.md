---
kind: fix
---
gbrain sync on a source without managed persistence now takes back uncommitted changes it imported once you discard them: the committed text returns, a restored file gets its page back, and the page of a removed untracked file is soft-deleted (gbrain restore brings it back within 72 hours). It remembers only what syncs import from this release on. If an earlier sync left discarded text in a page, run gbrain sync --full --source <id> once; to remove the page of an untracked file you deleted earlier, use gbrain delete <slug>.
