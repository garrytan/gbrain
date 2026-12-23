---
kind: action
---
After a restore, a note saved without naming a source could land in the skills source. A restore now keeps the setting that prevents this. If you restored a brain with v0.60.882.0, run gbrain skills personal-source --enable --yes once more, or gbrain config set sources.default default. Notes saved in the wrong place stay there: gbrain doctor shows how many there are and how to move them.
