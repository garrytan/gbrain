---
kind: action
---
A restored backup keeps what you decided about each source: a read-only mirror, a Git-canonical source, shared-skills opt-outs, trust and guest settings, pull strategy and precedence. Earlier releases dropped them. If you restored a backup with an earlier release, open .gbrain/restore-detached.json, which lists what each source had, and set it again: gbrain sources mirror-readonly <source>, gbrain sources canonical <source> --to git, gbrain sources shared-skills <source> off. Until then a save writes files that these settings would not allow, such as into the mirror's folder. This release doesn't change a brain that was already restored.
