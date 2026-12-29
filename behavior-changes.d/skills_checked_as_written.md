---
kind: default
---
`gbrain skills check`, `activate` and `follow-dir` no longer refuse a skill because it holds a key, and `share` no longer refuses one because it names a person the brain knows, or because the brain's `known_names` could not be read. `share` still refuses a skill that holds a key, because it goes to other people. The JSON of `skills check` no longer has `privacy`, and the JSON of `skills share` no longer has `scrub`. A followed revision that was quarantined only for a key installs at the next `gbrain skills follow-dir --sync`.
