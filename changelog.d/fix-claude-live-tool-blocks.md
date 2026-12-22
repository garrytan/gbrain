---
bump: patch
---

**A live Claude sync now reads a conversation's tool steps, as an import of the account export does.**

### Fixed
- `gbrain connectors sync claude` asks claude.ai for the tool steps and applies the same reference-library rules to them as to an account export. Replies are no longer saved with "This block is not supported on your current device yet." in place of a tool step.
- On a brain with a reference library, a conversation that arrives without its tool results is not saved. It counts as unresolved, the sync says so, and later syncs try it again.
