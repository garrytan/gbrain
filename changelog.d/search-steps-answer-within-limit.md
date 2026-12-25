---
bump: patch
---

**On a brain much larger than the server's memory, the first search for a common word now brings keyword results instead of losing them at the 8-second limit.**

### Fixed
- On Postgres, the keyword step ranks matches before it looks up their pages. For a typical question on our made-up brain with 345,000 pages that takes about 14,400 disk reads instead of 35,000. The rows and their order stay the same.
- A keyword, title or vector step that still runs out of time now answers from the matches it can read quickly, and the search says that the result is incomplete. Before, the step returned nothing. With nothing in memory and a slow disk, 4 of 6 first searches used to lose a step. Now all 42 first searches we ran brought keyword results, 12 of them during an import, and one lost its title step. Such a first search can still take 10 to 20 seconds.
- One timeout no longer switches keyword results off for the same search for up to 10 minutes. The slow statement is still skipped, but the search answers from a quick one.
- The page count and the repeat in the background no longer crowd out the search itself on the disk.
- The server logs a step that ran out of time at most once a minute, without the search text.

### To take advantage
- Nothing to do after upgrading, except restarting `gbrain serve` if it runs all the time.

<!-- behavior-change: search_steps_answer_within_limit -->
