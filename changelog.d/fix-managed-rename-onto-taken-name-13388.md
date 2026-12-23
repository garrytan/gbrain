---
important: data-loss
---
**Renaming a note onto a name that a stored page already has no longer deletes the note's page.**

### Fixed
- On a brain where gbrain manages the checkout (the `gbrain init` default), a note renamed in Git to the name of a page stored without a file was held, but its old page was still deleted. If another page had the same text, or the page was deleted through Git, the purge later removed its takes, grades, raw data and identity record for good. Sync now records the rename on the held file and keeps both pages as they are. (#13388)
- The same now holds when the name belonged to a deleted page, also with `sync.holds=fail`, where sync stops and says why. Until now sync brought the deleted page back with the note's text and deleted the note's own page.
- The hold names both pages and says how to keep both. Rename the file to a name no page has and commit, and the next sync moves the note's page there with everything saved on it.
- `gbrain repair file-drift` and `gbrain sources reconcile` no longer settle such a held file into the other page, which let the next sync delete the note's page. They refuse and name the page the file belongs to.
- Restoring the other page while the file waits no longer lets the next sync overwrite it. Moving the waiting file back and putting another note at the name no longer mixes up the two notes' pages.
- A page removed with `gbrain delete` whose file is gone from Git too no longer takes the name away from the renamed note, and neither does a page deleted through Git while deletes are paused (`sync.admission=imports_only`, `sync.max_deletes`). The note's page used to be deleted there as well.
- The same goes for a file removed in one commit and a note renamed to its name in the next, before a sync ran, also when the note was edited or both had the same text. Sync used to put the note's text on the other page and delete the note's own. It now follows renames commit by commit, so when two notes have the same text, the page of the one you renamed is kept.
- If an earlier version already deleted the note's page, move the file back to its old name, commit and sync within 72 hours. The page comes back with everything saved on it. If sync holds the file instead, the page at the newer name is still there. Check that page, delete it with `gbrain delete` if you don't need it, and sync again.
- A held file no longer waits for a page you have since deleted. The next sync looks at it again.
- A code file or an image waits this way only when something was saved on its page, such as raw data or a take. Otherwise its page repeats the file, so sync imports the file under its new name, as before.
