---
important: data-loss
---
**`gbrain forget --purge` now removes the claim from the page's file too when the claim is also a take or has a line break in it.**

### Fixed
- When the same claim was in a page's facts table and its takes table, a purge removed it from the database but left the text in the page's Markdown file: gbrain took the leftover take for an edit of yours and didn't touch the file. A claim with a line break (`<br>`) stayed the same way when a Git job or a later write compared the file. Both are now removed, on brains whose files gbrain manages. (#13472)
- A file that holds anything gbrain didn't write or import itself still stays as it is, also when you only added a note to the purged row. The receipt names such files; remove the text there yourself.
- If a purge left text in a file before this version, the next write to that page removes it. Older Git commits still hold the text, as after any purge.
- A Git job for a page whose file holds an edit gbrain doesn't know no longer keeps failing with `effect_unavailable`. It leaves the file alone and finishes.
- The purge preview and receipt also count a file, a `.md.tmp` file or a Git commit that writes the claim as a table cell: with `<br>`, `<br/>`, `<br />` or `\|`.

### Known limits
- On pages over 1 MB, a purged claim that is also a take still stays in the file. The receipt names the file.
