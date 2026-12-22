---
important: data-loss
---
**`gbrain forget <id> --purge` removes only the purged row, so your own notes and columns in a facts or takes table stay, in the page and in every saved version (#13031).**

### Fixed
- A purge rebuilt the whole `## Facts` or takes table from the rows gbrain could read. A note between the rows, a column you added, a value such as `1,200` and result cells without a known quality were lost from the page, and from every saved version that held the claim, so they could not be restored. A purge now removes the fact's own line, and turns a take's own line into the row that keeps its number reserved. Every other line stays exactly as it was, also on pages stored in segments.
- A note that quotes the purged claim stays too. The purge receipt lists the page as still holding the claim, as it does for a quote anywhere else in the page.
