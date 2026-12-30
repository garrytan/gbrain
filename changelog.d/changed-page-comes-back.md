**When someone changes a page your agent already has, the agent is told, once, and gets the new text.**

### Fixed
- In a long Claude Code or Codex session, the prompt hook shows each page once. When somebody else changed the page in between, every other conversation got the new text and the one holding the old text got nothing. The page now comes back one time, marked "changed since you read it, what you have of it is out of date". It stays out when nothing but a tag changed, when the session saved or re-read the page itself, and when the page was deleted or made private. A pointer now ends with a short version, such as `[version 3b2666.69aaad]`.

Contributed by @DaCal90, who found it and measured it on #13538.
