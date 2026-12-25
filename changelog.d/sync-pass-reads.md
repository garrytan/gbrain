---
bump: patch
---

**On Postgres, a sync that finds little to do reads far less from the database, so it stops slowing down searches that run beside it.**

### Fixed
- Before a sync decides what to do with a page whose file or stored text moved, it looks up who wrote the page last. It did that for every deleted page, every page in a `storage.db_only` folder and every page whose file Git ignores, on every pass, although the answer can't change what happens to them. It now asks only for pages it can matter to, and unpacks a stored write only when the answer is in it. On our made-up brain with 8,000 such pages, that lookup went from 127,426 blocks a pass to none. Every page is treated as before.
- Counting the text that still needs an embedding no longer reads every piece of text in the brain. It looks up the unembedded pieces and the pages embedded with another model separately: 77,766 blocks instead of 403,880 on the same brain, with the same count.

### To take advantage
- Nothing to do after upgrading, except restarting `gbrain serve` if it runs all the time.
