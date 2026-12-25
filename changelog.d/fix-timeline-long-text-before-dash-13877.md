**A note with one very long dated line can be saved again, and no longer stops the sync of the notes after it.**

### Fixed
- A dated line such as `- **2026-03-02** | text` with a few thousand characters before its first dash made the whole page fail with `storage_error`, on every sync and `put_page`. The text before the dash was filed as the entry's source, which the database index can't hold. Such a line is now one entry with its whole text. The first sync after the upgrade imports the notes that were held for it.
- `gbrain timeline-add` with a `--source` over 2,648 bytes says so, instead of failing with a database error.

Contributed by @DaCal90 (#13877).
