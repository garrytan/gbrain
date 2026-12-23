---
bump: patch
important: data-loss
---

**Importing a shortened chat file again keeps the turns that are already saved, and what you wrote on the page.**

### Fixed

- When a tool shortens its own chat file, `gbrain transcripts ingest` no longer replaces the saved page with the shorter chat. It adds the new turns and keeps the ones the file no longer holds. This happens when Grok compacts a long chat and when a Codex session grows past the size that gbrain reads in full (#13414).
- The conversation archive keeps saving a chat after it was shortened. Before, a day that had lost earlier turns kept its old page and never got the new ones.
- Notes and dated timeline entries that you or an agent added to a chat's page stay when the chat is imported or synced again, or when the archive writes the day again. Before, a new import deleted them. A note written under a message moves above the chat, so that no speaker is made to say it (#13821). `gbrain history <page>` lists earlier versions of a page that lost some, and `gbrain revert <page> <version> --force` brings one back.
- Known issue: when you wrote a note under the last reply of a Grok chat that an older version of gbrain saved, and the chat goes on, that reply can appear twice. One of the two has your note inside it, as if the assistant had written it, and later imports keep it that way. No text is lost.
- `gbrain transcripts ingest` says how many saved turns it kept that the chat files no longer hold.
