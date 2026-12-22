---
kind: action
---
A restored backup keeps each source's owner_only setting (iMessage and Apple Contacts sources included) and an extract_atoms opt-out. Earlier releases dropped both. If you restored a backup with an earlier release, check which sources should be owner-only and set that again before anyone else gets access. Pages made from those sources in the meantime may still be open to others; a command to find and close them will follow. This release doesn't change a brain that was already restored. To see which sources were owner-only, run gbrain config get restore.<restore_id>.detached_execution; the id is in .gbrain/restore-detached.json, and iMessage sources always count. To set one again, run gbrain sources set-owner-only <id> on.
