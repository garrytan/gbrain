---
bump: patch
important: data-loss
---

**A long Gemini CLI chat keeps everything that was said after Gemini CLI compresses it.**

### Fixed

- When Gemini CLI compresses a long chat, the conversation archive and `gbrain transcripts ingest` no longer remove the earlier turns from the saved page, and no longer save Gemini CLI's own summary, or its copies of the latest turns, as part of the chat (#13408).
- A message whose request you cancelled, or whose request failed, stays on the saved page. A turn you take back with `/rewind` is still removed. When the session file does not show which of the two happened, the turns stay and the run says so.
- A day that already lost turns this way is completed by the next archive run while it is one of the last three days. For an older day, run `gbrain transcripts archive backfill --from <day>`. Both need the session file, which Gemini CLI deletes after 30 days by default.
