---
kind: action
---
After a restore, a note saved without naming a source could land in the skills source. A restore now keeps the settings that prevent this. If you restored a brain with v0.60.882.0 or older, run gbrain doctor --fix --only shared_skills_sources. Notes saved in the wrong place stay there: gbrain doctor shows how many there are and how to move them (it doesn't count them on the Rust engine).
