---
important: data-loss
---
**A GitHub item, Slack day, meeting, iMessage day or transcript part deleted at its source no longer takes your own takes, timeline entries, facts, tags and links with it.**

### Fixed

- When an item was deleted at its source, its page and everything you had added to it was erased. On an older brain that happened at once. On a new one it happened after 72 hours. The page is still hidden at once from search, lists, counts, exports and connected agents, but it now stays stored if you added something to it. Pages you added nothing to are erased after 72 hours. If the item comes back, your additions are still there. (#13632)
- **What this means for deleted text.** The text of an item deleted at the source stays stored and hidden if you had added something to it, until you erase it. `gbrain pages purge-deleted --dry-run` lists these pages with the exact command to erase each one (`gbrain delete <slug> --purge --source-id <id> --expected-revision <revision>`) or to restore it, and `gbrain doctor` shows how many there are. Connected agents can't run that list. (#13632)
- A connected agent can no longer read, list, restore or overwrite a page whose item was deleted at its source, even with `include_deleted`. It gets the same answer as for a page that doesn't exist. Your own commands and your own connection still can. Before, such a page was readable that way until it was erased. (#13632)
- On an older brain, `gbrain restore` now works for these pages. Before, there was nothing left to restore. (#13632)
- When a page's file is gone, `gbrain restore` names a `--detach` command. That command now works as printed. Before, it failed because the page's revision was missing. (#13632)

Google mail, calendar and contacts and Apple Contacts work as before. A page you delete yourself is still erased after 72 hours.

<!-- behavior-change: source_deleted_pages_kept_13632 -->
