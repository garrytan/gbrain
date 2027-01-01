---
important: security
---
**`derived_from` can name a page with a link, and on the Rust engine Git hears of a forgotten fact if a folder is listed meanwhile.**

### Fixed
- An entry of `derived_from` can be a link: `[[meetings/call]]`, `[[meetings/call|The call]]` or `[The call](../meetings/call.md)`. It counts as the page it names, so a summary is private while that page is, and opens again with it. That holds on PGLite, Postgres and the Rust engine, also for pages that are there already, and nothing needs to be saved again. To share such a summary, take the link out of `derived_from`.
- An entry that names no page stays as it is. A file name without its folder isn't looked for in other folders, and two links in one entry, or a link among other words, aren't read.
- On the Rust engine, when a fact was forgotten on several pages and one of their folders was added to `storage.db_only` in `gbrain.yml` before Git had that, the whole change stayed on this machine. Another brain on the same repository went on giving the fact as current. Only what belongs to that folder stays here now, and Git gets the rest. This doesn't send out what an earlier version kept on this machine.
- Migration v368 adds a small index of the pages with a link in `derived_from`, for the purge of private pages. On Postgres it is built while the brain goes on saving, and dropping it changes no answer.
- The Rust engine's store has a new format. It's brought up to date when the brain is opened, and an earlier version doesn't open it after that.

Reported by @joelsartain and @DaCal90.
