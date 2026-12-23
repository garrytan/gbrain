---
kind: default
---
`gbrain skills check`, `activate`, `follow-dir` and `share` no longer refuse a skill for what it says. A key or a known person's name in a skill or its example requests is saved, followed and shared as written; before, the check failed, a followed revision was quarantined, and sharing refused, also when the brain's `known_names` could not be read. `gbrain skills share --dry-run` still shows the exact files before anything is proposed, and a publisher still approves them. The JSON of `skills check` no longer has `privacy`, and the JSON of `skills share` no longer has `scrub`. A followed revision that was quarantined only for this installs at the next `gbrain skills follow-dir --sync`.
