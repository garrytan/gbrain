---
important: data-loss
---
**A note gbrain wrote keeps its page, attachments and links when you move its file before the next sync.**

### Fixed
- On a brain where gbrain manages the checkout (the `gbrain init` default), moving or renaming a file right after an agent wrote to it left sync unable to recognize the note. A new note ended up as two live pages with the same text. A note that was already committed became a new page, and the old page was deleted with its attachments and raw data 72 hours later. Sync now moves the page, with its facts, attachments, raw data and backlinks, when exactly one new file holds the bytes gbrain last wrote for it. Contributed by @DaCal90 (#13358).
- If an earlier sync already held such a page as missing its file, the next sync moves it and releases the hold.
- A note that was committed first may also be edited when you move it, and may move more than once: sync follows the moves your commits name. The same holds where gbrain doesn't manage the checkout (`gbrain init --db-only` with a connected folder), also with `gbrain sync --full`.
- Two copies, a file no commit held that was edited after the move, and a new name that another page or file already has are still not guessed at. The page stays live, and `gbrain sources status` lists it as held. Pages that were already doubled stay doubled.
