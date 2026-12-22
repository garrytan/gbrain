---
important: data-loss
---
**Calendar and contact pages keep their name when the event or person is renamed or rescheduled, so what you added to them is no longer lost.**

### Fixed
- Before, a renamed or rescheduled Google Calendar event, or a renamed Google or Apple contact, got a new page and the old one was deleted. Facts, takes, tags, timeline entries, links and open loops saved on the old page were left behind. Now sync updates the title and text of the page it already has, and everything you added stays on it, including who may read it. Reported and first fixed by @DaCal90 (#13087).
- The date in a calendar page's name can now be an old one. To list the meetings on a day, use `gbrain list --where event_date=2026-12-22 --source-id __all__ --json`. If you have your own script that looks meetings up by the date in the name, switch it to this command. Calendar pages saved by an older version may have no `event_date` yet; `gbrain sync --source <id> --full` adds it to every event Google still lists in the sync window. The bundled briefing and daily prep skills already use `event_date`.
- Pages that an earlier version already moved to a new name stay where they are.
- A new contact with the name of a deleted contact's page gets a page with a longer name instead of taking over the deleted page's notes. Sync says which page holds the name and prints the `gbrain restore` command.
- When a deleted event or contact comes back under another name, it gets a new page. Each sync names the older page and how to restore it, until deleted pages are purged.
- On an unmanaged brain, a calendar, contact or email page with a tag you added keeps updating. Before, it stopped after the first update with `file_database_drift`.
- On an unmanaged brain, text you purged stays out when the event or contact goes back to it. Before, it could come back once a fact had been added to the page.
- A Google contact is refused, with both copies left alone, when its stored page and its file name different contacts.
- A note of your own that carries a contact's ID, such as a call note in `meetings/`, is no longer taken for that contact's page.
- Changing a source's contacts directory applies to new contacts only; existing pages stay where they are.

<!-- behavior-change: connector_pages_keep_names_13087 -->
