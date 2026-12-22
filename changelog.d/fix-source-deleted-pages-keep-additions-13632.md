---
important: data-loss
---
**A GitHub item, Slack day, meeting, iMessage day or transcript part deleted at its source no longer takes your own takes, timeline entries, facts, tags and links with it.**

### Fixed

- When an item was deleted at its source, its page and everything you had added to it was erased. On an older brain that happened at once. On a new one it happened after 72 hours. The page is still hidden at once from search, lists, counts, exports and connected agents, but it now stays stored if you added something to it. Pages you added nothing to are erased after 72 hours. If the item comes back, your additions are still there. (#13632)
- **What this means for deleted text.** The text of an item deleted at the source stays stored and hidden if you had added something to it, until you erase it with `gbrain delete <slug> --purge --source-id <id>`. `gbrain pages purge-deleted --dry-run` lists these pages with the commands to erase or restore each one, and `gbrain doctor` shows how many there are. Connected agents can't run that list. (#13632)
- On an older brain, `gbrain restore` now works for these pages. Before, there was nothing left to restore. (#13632)

Google mail, calendar and contacts and Apple Contacts work as before. A page you delete yourself is still erased after 72 hours.

<!-- behavior-change: source_deleted_pages_kept_13632 -->
