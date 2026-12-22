---
important: data-loss
---
**`gbrain forget <id> --purge` removes only the purged row, so your own notes and columns in a facts or takes table stay, in the page and in every saved version (#13031).**

### Fixed
- A purge rebuilt the whole `## Facts` or takes table from the rows gbrain could read. A note between the rows, a column you added, a value such as `1,200` and result cells without a known quality were lost from the page, and from every saved version that held the claim, so they could not be restored. A purge now removes the fact's own line, and turns a take's own line into the row that keeps its number reserved. Every other line stays exactly as it was, also on pages stored in segments.
- A fact forgotten earlier in the same table no longer costs the notes, or another row its exact values. gbrain rebuilt that table to strike the forgotten row and saved the result over the page, which dropped the notes, turned a price of `€1,200` into `1200` and a confidence of `0.734` into `0.73`. If you had forgotten a fact and then saved another one on the same page, the page's saved versions may no longer have the original numbers; look for them in an earlier commit of the page's file in your brain folder's Git history. gbrain now strikes only the forgotten row's own line. This also covers `gbrain forget` without `--purge` where it takes this path.
- On a managed brain, a page file that an older version left without those notes gets them back from the database with the next write or purge of that page. gbrain does this only when it wrote exactly those bytes itself and the file differs from the page only by what the old rebuild lost. A file with an edit of yours is held for you to decide, as before.
- If you save a page's file just as gbrain is about to replace it, gbrain now checks the file once more right before replacing it, and leaves your version alone. Before, a save in that short moment was lost.
- A note that quotes the purged claim stays too. The purge receipt lists the page as still holding the claim, as it does for a quote anywhere else in the page.
