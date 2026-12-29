---
important: security
---
**A move with the older copier keeps every page's rows and who can read them.**

### Fixed

- `gbrain migrate` now gives every reader the same pages, facts and links on the new brain as on the old one. This matters for a brain that other people or agents can read, when you move it to PGLite, or to Postgres with `migrate.graduation` turned off. Severity is high for those brains, so upgrade to the next release before you move one.
- Deleted pages move along and stay deleted. You can restore one on the new brain with its text, tags and links. Attachments and takes on a deleted page still stay in the old database. The command says how many before it copies anything, so keep the old database if you may restore such a page later.
- The old names of renamed and merged pages move along too.
- Running a move again after an interruption also deletes or restores the pages you deleted or restored in between. It stops, and names an example, if the new brain has pages that the old one no longer has. It also stops if a fact was changed only on the new brain.
- A page or fact you add, edit or delete on the old brain while the move runs now stops the switch. Run the command again to copy it as it is now. If something was removed for good, the command says to use `--force`, which starts over.
- Not fixed yet: when you run a move again after an interruption, a setting you removed in between still applies on the new brain. A plain timeline entry that you added only there stays, but links and event entries that you added only there are deleted. Add those after the move has finished.

### Changed

- A brain with folder rules is refused before anything is copied, because the older copier doesn't bring those rules along. The message names the way to Postgres that does. There is no move to PGLite for such a brain yet.
