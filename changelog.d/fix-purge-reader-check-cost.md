**Deleting a page for good is quick again on a brain with a lot of facts.**

Since 0.60.891.0, deleting a page for good could take very long on a large brain. The step that keeps a deleted page's facts from reaching more people looked at every fact again and again, so the delete could run into the database's time limit, and other saves waited behind it.

### Fixed
- The step now reads each table once per check and matches pages and facts itself. How long it takes no longer depends on whether the database has gathered statistics about its tables. It keeps exactly the same facts with their readers as before.
- It is the same for a single delete, the automatic cleanup of deleted pages, a removed source, and a rename onto another page's name.
