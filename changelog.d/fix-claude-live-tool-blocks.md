---
bump: patch
---

**A live Claude sync now reads a conversation's tool steps, as an import of the account export does.**

### Fixed
- `gbrain connectors sync claude` asks claude.ai for the tool steps and applies the same rules to them as to an account export, which keeps library excerpts out of memory.
- On a brain that has had a reference library attached, a conversation whose tool steps are missing or in an unknown form is not saved. `gbrain connectors sync`, `gbrain connectors status claude` and `gbrain doctor` say how many are waiting and why, and later syncs try them again.
