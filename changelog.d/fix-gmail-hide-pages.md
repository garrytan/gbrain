**Gmail sync now hides a saved email page instead of deleting it, and brings it back with everything you added when its thread gets a page again.**

### Fixed
- Gmail sync soft-deletes every page it takes away, also on a brain without the managed writer. While mail of the thread is still in Gmail, the automatic purge leaves the hidden page alone; facts, tags, dated entries, takes and links on it come back with the page.
- A thread whose first message was removed keeps its page, at the same address, when something was added to it. It used to get a new page without the additions.
- A page that loses its whole thread, or a removed message on a page with nothing added, is purged after the retention window as before, and can be restored until then.
- A page that was closed to other readers stays closed when it comes back, and a page under an access rule of its own keeps its address, so the rule still covers it.
- Google Calendar and Contacts pages that a sync takes away are soft-deleted too on a brain without the managed writer.
- Dated entries added to a Google page stay in the page's text on a brain without the managed writer, and a tagged page there keeps taking new replies.
- The sync result says "deleted for good" for the connectors that erase a page at once on a brain without the managed writer (GitHub, Slack, iMessage, meetings), instead of "recoverable 72h".

### Changed
- When a removed message stays in a page's version history, only the owner can read that version, and the sync result names the page (`removed_mail_in_history`). `gbrain pages prune-history <slug> --source <id> --keep 0` clears it.
- With `google.gmail.redact_credentials` on, a sync that redacts a page also deletes its older versions that hold the redacted value.

<!-- behavior-change: gmail_sync_hides_pages -->
