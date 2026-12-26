---
important: data-loss
---
**Facts from Slack and meetings stay when their page is updated, and a long Slack day is no longer sent to the model again with every message (#13176, #13133, #13695).**

### Fixed
- **Facts that disappeared:** every new Slack message and every edited meeting used to remove all facts gbrain had taken from that page. They came back only if the same text was read again, so a sync without extraction, a day over 8,000 characters or a day over 1 MiB lost them. Now a fact ends only when its text is no longer on the page, or when the page is deleted.
- **Paying twice:** each sync sent a changed Slack day or meeting to the model again from its start, and for a day over 8,000 characters it never read what was said later. The next read now starts at the first changed sentence. In a day over 8,000 characters, a change near the start still has the first 8,000 read again.
- **Private pages:** when a channel or meeting becomes private, its public facts still end, as before.

After an edit, an outdated fact stays if its old words are still on the page, or if gbrain had worded it very differently from the message ("$2 million" for "two million", say). It stays until you or your agent end it with `gbrain forget` or `gbrain correct`. The text below an edit is read again, so without embeddings a fact from it can be saved twice in different words. One read still covers at most 8,000 characters, so a reply far back in a very long day can be missed.

Facts removed before this release don't come back on their own. `gbrain recall --include-expired` lists them.

Contributed by @DaCal90.
