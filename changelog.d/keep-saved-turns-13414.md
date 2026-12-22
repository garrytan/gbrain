---
bump: patch
important: data-loss
---

**Importing a shortened chat file again keeps the turns that are already saved.**

### Fixed

- When a tool shortens its own chat file, `gbrain transcripts ingest` no longer replaces the saved page with the shorter chat. It adds the new turns and keeps the ones the file no longer holds. This happens when Grok compacts a long chat and when a Codex session grows past the size that gbrain reads in full (#13414).
- The conversation archive keeps saving a chat after it was shortened. Before, a day that had lost earlier turns kept its old page and never got the new ones.
- `gbrain transcripts ingest` says how many saved turns it kept that the chat files no longer hold.
