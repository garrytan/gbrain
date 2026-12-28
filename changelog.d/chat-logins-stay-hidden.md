---
important: security
---
**A login that looks like an email address stays hidden on the later days of a chat too.**

### Fixed
- In saved and imported chats, a login that gbrain has marked keeps its `<REDACTED:user-pattern>` mark in later messages, also after the tool has shortened its chat file. Other addresses stay readable. `gbrain transcripts archive backfill --from <day>` checks the days that 0.60.891.0 saved again.
- Known limit: if a chat file was shortened before you upgraded from 0.60.890.0 or earlier, GBrain may not be able to tell which address was a login. It then marks every address in what it adds to that chat, except those its pages already show. The tool's own chat file still has them. In a chat saved by an earlier version, an ordinary address that was the whole answer to a question about a password can get the mark too, once the chat has lost the question, the answer or a login said the same way. If a page still shows a login after the backfill, delete that page; `gbrain search` finds it.

Reported by @DaCal90, who also worked out where it came from. Contributed by @DaCal90.
