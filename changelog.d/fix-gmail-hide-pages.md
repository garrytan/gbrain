---
important: data-loss
---
**Gmail sync now hides a saved email page instead of deleting it, brings it back with what you added when its thread gets a page again, and keeps text you wrote into it when new mail arrives.**

### Fixed
- Gmail sync soft-deletes every page it takes away, also on a brain without the managed writer. While mail of the thread is still in Gmail, the automatic purge leaves the hidden page alone.
- A thread whose first message was removed keeps its page, at the same address, when something was added to it. It used to get a new page without the additions. A very large page now takes such changes too.
- A page whose mail left Gmail is purged after the retention window as before. It can be restored until then, together with what was added to it, and it is kept when the mail comes back in time.
- Text you wrote into the page of an email, a calendar event or a contact stays when a sync writes the page again. It moves below the mail, under "Notes added to this page", together with a title or field you changed. Sync used to replace it.
- A page's list of readers (`readable_by`) stays on it when new mail arrives. Sync used to replace it with `visibility: private`. When a thread has several saved pages, hidden ones included, new mail gets the limits of all of them.
- Only the owner can read a page that a Google sync hid. `include_deleted` shows it to nobody else, a list does not name it, a write to it by someone else is refused, and a restore gives the readers back.
- Facts and takes saved on an email page are no longer sent to the model that looks for open loops.
- Google Calendar and Contacts pages that a sync takes away are hidden in the same way and purged after the retention window. What you added to a removed contact does not go to the next contact of the same name.
- Dated entries added to a Google page stay in the page's text on a brain without the managed writer, and a tagged page there keeps taking new replies.
- The sync result says "deleted for good" for the connectors that erase a page at once on a brain without the managed writer (GitHub, Slack, iMessage, meetings), instead of "recoverable 72h".

### Changed
- When a removed message stays in a page's version history, only you can read that version, on the command line, and the sync result names the page (`removed_mail_in_history`). `gbrain pages prune-history <slug> --source <id> --keep 0` clears it. `search.remote_private_pages` does not open such a version.
- A page can keep the subject of a removed message in its address, or text of yours that quotes the message. Such a page is closed to everyone but the brain's owner (`gbrain access owner set`), and the sync result names it and says how to open it again (`removed_mail_on_page`). A brain with members and no owner closes it to every agent until you open it. A brain with one user leaves it open, names it, and says how to close it.
- After you clear a page's history with `gbrain pages prune-history`, gbrain can't tell your text on it from a message you remove before the next sync writes the page. The message then stays under your notes, the page is closed on every brain, and the sync result says to delete the message before you open the page again.
- With `google.gmail.redact_credentials` on, a sync that writes a page closes all its earlier versions to other readers, because they can hold values that redaction now takes out. No version is deleted.

### Not covered yet
- The date of a removed first message stays in the address of a page that is kept, and so does its subject.
- When a calendar event moves to another day or a contact is renamed, its page still gets a new address without what you added. The old page is hidden and can be restored for 72 hours.
- With `--access gbrainio`, a starred thread can still disappear when a new message arrives, because sync sees a star only on messages of the period it reads. The page is kept. Star the newest message and it comes back on the next sync, or run `gbrain restore <slug> --source-id <id>` (add `--detach` without the managed writer).

### If an older version uses the same brain
- An older gbrain on another machine with the same database, or one you go back to, leaves hidden pages alone while their mail is in Gmail (checked from v0.60.857.0 on; an earlier one may delete them). It doesn't bring them back, so restore the ones you need first.
- It doesn't show a removed message from an earlier version of a page that is kept. It can still show a hidden page, with `include_deleted`, to people who could read that page before. Upgrade every machine.
- It still deletes email pages itself when a thread stops getting one, as before this fix.

<!-- behavior-change: gmail_sync_hides_pages -->
