---
important: data-loss
---
**When an agent edits a note that holds a key or password, the key stays in the note.**

### Fixed
- Agents never see a stored key; they see a placeholder such as `<REDACTED:github_token>`. Saving that text back used to overwrite the key with the placeholder. The stored key now stays, whichever way the note is saved, and the receipt's `secrets_kept` says how many were kept. The agent still never sees them.
- If GBrain can't tell which key a placeholder stands for, it saves nothing and says so.
- You can still delete a key by leaving the placeholder out, or replace it by writing something else there. [How it works](docs/guides/write-refusals.md#placeholders-in-saved-text).

Reported by @DaCal90 (#13053).

<!-- behavior-change: saved_text_keeps_secrets_13053 -->
