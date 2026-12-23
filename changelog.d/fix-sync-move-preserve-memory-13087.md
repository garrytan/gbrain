---
important: data-loss
---
**Calendar and contact pages keep their name when the event or person is renamed or rescheduled, so what you added to them is no longer lost.**

### Fixed
- Before, a renamed or rescheduled Google Calendar event, or a renamed Google or Apple contact, got a new page and the old one was deleted. Facts, takes, tags, timeline entries, links and open loops saved on the old page were left behind. Now sync updates the title and text of the page it already has, and everything you added stays on it, including who may read it. A dated entry whose source is a diary page, or one sync can't write back exactly, leaves the page's text and stays on its timeline (`gbrain timeline <slug>`). Reported and first fixed by @DaCal90 (#13087).
- The date in a calendar page's name can now be an old one. To list the meetings on a day, use `gbrain list --where event_date=2026-12-22 --source-id __all__ --json`. If you have your own script that looks meetings up by the date in the name, switch it to this command. Calendar pages saved by an older version may have no `event_date` yet; `gbrain sync --source <id> --full` adds it to every event Google still lists in the sync window. The bundled briefing and daily prep skills already use `event_date`.
- Pages that an earlier version already moved to a new name stay where they are.
- A new contact with the name of a deleted contact's page gets a page with a longer name instead of taking over the deleted page's notes. Sync says which page holds the name and prints the `gbrain restore` command.
- An event or contact that is deleted and comes back, also under another name, gets its own page back until deleted pages are purged. A page you deleted yourself comes back only while the item is still called what it was called then; under another name the item gets a new page, as before. On an unmanaged brain a deleted Google page is usually gone at once, so it gets a new one, and an Apple contact that comes back under another name gets a new page while its old one can still be restored.
- When an earlier version left a deleted page that still holds notes for an item with another page, each sync names it and how to restore it, until deleted pages are purged.
- An access rule on a calendar month folder covers the pages named there, not every meeting in that month. Use a rule on `calendar/` for all of them.
- On an unmanaged brain, a calendar, contact or email page with a tag you added keeps updating. Before, it stopped after the first update with `file_database_drift`.
- On an unmanaged brain, a calendar, contact or email file with a comment in its frontmatter (`# …`) is left as it is, and sync asks you to move that line. Before, the next update dropped the comment.
- Text you purged stays out when the event or contact goes back to it. Before, it could come back once you had added a fact or a private label to the page.
- A Google contact is refused, with both copies left alone, when its stored page and its file name different contacts.
- A page of your own that carries a contact's or event's ID, or has the name a cancelled event would have, is left alone. **If you changed the company, the role beside it or the opening lines of a contact's page, that page gets no more updates from sync.** It stays as you left it, and if the contact is renamed later, it gets a new page that is just as restricted.
- A new page for an item that already has another page, also a deleted one, starts with that page's private label or named readers. If its pages have different ones, or an access rule covers the old page and not the new one, the new page starts private. It can then be more private than it needs to be, until you change it.
- Changing a source's contacts directory applies to new contacts only; existing pages stay where they are.

<!-- behavior-change: connector_pages_keep_names_13087 -->
