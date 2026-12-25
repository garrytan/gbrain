---
bump: patch
---

**On Postgres, a search on a large brain no longer reads every page to find out which person or company it names.**

### Fixed
- The step that looks for a page named in the question asks the title index instead of testing the title of every page. On our made-up brain with 351,000 pages and nothing in memory, a typical question took 42 disk reads instead of 63,808. It finds the same pages, and hidden pages stay hidden. A question of more than about 50 words still reads every title.
- `gbrain serve` counts missing links, dates and embeddings in the background to suggest improvements. When a brain is too large to finish those counts in 3 seconds, `serve` no longer starts a longer count of the whole brain after them, and new sessions don't repeat the attempt for 6 hours. `gbrain onboard --check` and `gbrain features` still show everything.

### To take advantage
- Nothing to do after upgrading, except restarting `gbrain serve` if it runs all the time.
