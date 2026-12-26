---
important: data-loss
---
**The nightly cycle no longer deletes a note whose whole text is its title or heading.**

<!-- behavior-change: heading_only_pages_stay -->

### Fixed
- The nightly cycle folds a top-level page that is only a name (`alice.md` with `# alice`) into that person's page and deletes it. It treated any page with nothing under its heading that way, so `alice.md` with `# Alice moved out, door code 4512` was deleted with its file, and the line was on no other page. Such a page now stays when its title or first heading says more than its own name or the other page's. The same goes for words in the heading above its facts (`## Facts from the visit, ...`) or on the line they start on.
- A page that only holds its name, or the other page's name, is folded in as before.
