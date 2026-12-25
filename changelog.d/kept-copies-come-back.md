---
important: data-loss
---
**The copies the nightly cleanup keeps of deleted pages are harder to lose, and pages come back from them complete.**

### Fixed
- `gbrain sources remove <id>` called a source empty when only copies of deleted pages were left in it, and dropped them. Now it counts the copies and asks for `--confirm-destructive`.
- On a brain kept only in the database, a new page's attachment could overwrite the stored file a copy still needs. The upload is refused instead.
- A page over 1 MiB that you bring back with `gbrain pages kept restore` can be found by search again. If a restored page is already missing from search, save it under a new name: `gbrain get <page> > page.md`, then `gbrain put <new-name> --file page.md`.
- A long page comes back after `gbrain forget <id> --purge` cut a claim out of its copy. Before, the restore failed.
- A restore that stopped halfway is no longer listed as done, and the next `gbrain pages kept restore <id>` finishes it.
- A page restored under another name with `--to` no longer points to its old file, and names it had before a rename lead to it again.

Contributed by @DaCal90.
