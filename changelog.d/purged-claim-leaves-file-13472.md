---
important: data-loss
---
**`gbrain forget --purge` now removes the claim from the page's file too when the claim is also a take or has a line break in it.**

### Fixed
- When the same claim was in a page's facts table and its takes table, a purge removed it from the database but left the text in the page's Markdown file. gbrain took the leftover take for an edit of yours and didn't touch the file. A claim with a line break (`<br>`) was left behind the same way. Both are now removed from the file, on brains whose files gbrain manages. (#13472)
- If a purge left text in a file before this version, the next write to that page removes it. Older Git commits still hold the text, as after any purge.
- A Git job for such a page no longer keeps failing with `effect_unavailable` when the page's file holds an edit gbrain doesn't know. It leaves the file alone and finishes.
- The purge preview and receipt now also count a file whose table writes the claim with `<br>` or `\|`.
