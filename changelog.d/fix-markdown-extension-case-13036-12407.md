---
important: data-loss
---
**Notes named `.MD` or `.MDX` are imported, and renaming `plan.md` to `plan.MD` no longer deletes the page.**

### Fixed
- Sync now treats `.md` and `.mdx` alike whatever the case of the extension. Before, a `.MD` file was skipped without a message, and a rename that changed only the case of the extension soft-deleted the page. `README.MD`, `AGENTS.MD` and the other repository files stay out, as their lowercase forms do. Contributed by @DaCal90 (#13036) and @Masashi-Ono0611 (#13093).
- The first sync after the upgrade imports the files that were skipped and brings back a page lost to such a rename, with its takes and links, unless the 72-hour purge already removed it. After the purge the note comes back from its file as a new page. The sync deletes nothing and leaves pages that are already there alone.
- Links to and from `.mdx`, `.MD` and `_`-prefixed notes are read on every sync. Before, syncing a note dropped its links to them. A link written as `guide.mdx` or `plan.MD` resolves too, and `check-backlinks` covers the same files. Contributed by @DaCal90 (#12407). To restore links dropped earlier, run `gbrain extract links --source db`.
- A `.MD` or `.MDX` file changes, moves or deletes only the page that came from that file. When the page at its name belongs to another file, or was saved without one, sync leaves the page alone, holds the file, and names both in `gbrain sync status`. Rename the held file to import it. Takes, links and timeline entries come only from the file the page was made from.
- A page made from a `.mdx` note is saved back to that note. Before, saving it wrote a second file ending in `.md`.
