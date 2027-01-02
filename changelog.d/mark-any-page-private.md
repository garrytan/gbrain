**`gbrain repair visibility --slug` makes any page private, whatever its file looks like.**

<!-- behavior-change: mark_any_page_private -->

Until now it held or refused three kinds of page. It marks them like any other now, and the page's trust level, text, timeline and facts stay as they are.

### Fixed
- **A file without a header** gets one in front that says `visibility: private`. Everything after it stays byte for byte. If gbrain had read the title, type, date or tags from the file's path, those lines are written down as well, so the page reads the same.
- **A page stored in pieces,** or one so long that saving it again would split it, is marked as it is stored.
- **A page with a doubled facts marker** is marked too. The fault stays as it was and is still reported.

The mark goes into the database and the file together, and `gbrain sync`, `sync --full`, a later edit of the file and a brain rebuilt from Git all keep it. The preview and `--expect` work as before. A page whose file says something else than the page is still held, with the command that settles it.

Private pages on the Rust engine are marked by saving them with `visibility: private`; `gbrain repair` isn't there.
