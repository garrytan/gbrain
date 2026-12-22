---
important: data-loss
---
**Gmail sync now hides a saved email page instead of deleting it, and brings it back with the facts, tags, dated entries, takes and links you added when its thread gets a page again.**

### Fixed
- Gmail sync soft-deletes every page it takes away, also on a brain without the managed writer. While mail of the thread is still in Gmail, the automatic purge leaves the hidden page alone.
- A thread whose first message was removed keeps its page, at the same address, when something was added to it. It used to get a new page without the additions. A very large page now takes such changes too.
- A page whose mail left Gmail is purged after the retention window as before. It can be restored until then, together with what was added to it, and it is kept when the mail comes back in time.
- A page's list of readers (`readable_by`) stays on it when new mail arrives. Sync used to replace it with `visibility: private`. When a thread has several saved pages, hidden ones included, new mail gets the limits of all of them.
- Only the owner can read a page that a Google sync hid. `include_deleted` shows it to nobody else, a list does not name it, a write to it by someone else is refused, and a restore gives the readers back.
- Facts and takes saved on an email page are no longer sent to the model that looks for open loops.
- Google Calendar and Contacts pages that a sync takes away are hidden in the same way and purged after the retention window. What you added to a removed contact does not go to the next contact of the same name.
- Dated entries added to a Google page stay in the page's text on a brain without the managed writer, and a tagged page there keeps taking new replies.
- The sync result says "deleted for good" for the connectors that erase a page at once on a brain without the managed writer (GitHub, Slack, iMessage, meetings), instead of "recoverable 72h".

### Changed
- When a removed message stays in a page's version history, only you can read that version, on the command line, and the sync result names the page (`removed_mail_in_history`). `gbrain pages prune-history <slug> --source <id> --keep 0` clears it. `search.remote_private_pages` does not open such a version.
- With `google.gmail.redact_credentials` on, a sync that writes a page closes all its earlier versions to other readers, because they can hold values that redaction now takes out. No version is deleted.

### Not covered yet
- Text you wrote into an email page yourself. New mail still replaces the page's text, your text then stays only in the page's version history, and it is lost for good when the page is purged. Facts, tags, dated entries, takes and links are safe.
- The date and subject of a removed first message can stay in the address of a page that is kept.
- When a calendar event moves to another day or a contact is renamed, its page still gets a new address without what you added. The old page is hidden and can be restored for 72 hours.
- With `--access gbrainio`, a starred thread can still disappear when a new message arrives, because sync sees a star only on messages of the period it reads. The page is kept. Star the newest message and it comes back on the next sync, or run `gbrain restore <slug> --source-id <id>` (add `--detach` without the managed writer).

### Before you use an older version with the same brain
- An older version does not know that a hidden page's mail is still in Gmail, so its nightly cleanup deletes the page for good. First run `gbrain config set purge.retention_hours 876000`, then restore the hidden pages you want to keep, then install the older version.
- The same goes for an older gbrain on another machine that uses the same database. Upgrade every machine, or set `purge.retention_hours` as above until you have. The older one also still shows hidden pages and earlier versions to readers that this version closes them to.

<!-- behavior-change: gmail_sync_hides_pages -->
