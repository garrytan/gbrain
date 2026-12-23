---
important: data-loss
---
**A GitHub item, Slack day, meeting, iMessage day or transcript part deleted at its source no longer takes your own takes, timeline entries, facts, tags and links with it.**

### Fixed

- When an item was deleted at its source, its page and everything you had added to it was erased. On an older brain that happened at once. On a new one it happened after 72 hours. The page is still hidden at once from search, lists, counts, exports and connected agents, but it now stays stored if you added something to it. Pages you added nothing to are erased after 72 hours. If the item comes back, your additions are still there. (#13632)
- **What this means for deleted text.** The text of an item deleted at the source stays stored and hidden if you had added something to it, until you erase it. `gbrain pages purge-deleted --dry-run` lists these pages with the exact command to erase each one (`gbrain delete <slug> --purge --source-id <id> --expected-revision <revision>`) or to restore it, and `gbrain doctor` shows how many there are. Connected agents can't run that list. (#13632)
- A connected agent can no longer read, list, restore or overwrite a page whose item was deleted at its source, even with `include_deleted`. When it asks to read one, it gets the same answer as for a page that doesn't exist. Your own commands and your own connection still can. Before, such a page was readable that way until it was erased. (#13632)
- On an older brain, `gbrain restore` now works for these pages. Before, there was nothing left to restore. (#13632)
- If more than one machine uses the same database, upgrade all of them. An older version still erases these pages after 72 hours, because it doesn't know they're kept. (#13632)
- When `gbrain migrate` copies your brain page by page, hidden pages stay in the old database. It now says how many of them are kept pages, so you can restore those first. (#13632)
- When a page's file is gone, `gbrain restore` names a `--detach` command. That command now works as printed. Before, it failed because the page's revision was missing. (#13632)

Your own text counts when you or your agent saved the page at any time, even if the source changed it later. On pages from before GBrain recorded who wrote what, and on some pages over 1 MiB, it can't always tell your edits from the source's. It then keeps the page, so pages you never changed may show up in the list.

One exception: before 0.60.273.0, `gbrain migrate --to` could copy pages without their history or who wrote them. If you edited such a page before the move, and its item changed at the source before you installed this version, GBrain may not recognize your edit. When the item is deleted at its source, the page can then still be erased after 72 hours, unless you also added something else to it, such as a take.

Google mail, calendar and contacts and Apple Contacts work as before. A page you delete yourself is still erased after 72 hours.

<!-- behavior-change: source_deleted_pages_kept_13632 -->
