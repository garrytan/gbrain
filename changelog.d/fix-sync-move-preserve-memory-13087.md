---
important: data-loss
---
**Preserve brain-added facts, tags, timeline entries, typed links, open loops, rename aliases, and private visibility when Calendar, Contacts, or Gmail sync moves a page to a new slug (#13087).**

### Fixed
- Calendar event reschedules and renames, Google Contacts and Apple Contacts renames, and Gmail thread subject changes now preserve brain-added `remember` facts (keeping their original trust tier, write origin, and `valid_from` date), manual tags and tag sources, timeline entries, `## Links` fences, dated link transitions and relationships, open loops, takes, rename aliases, and private visibility frontmatter across both unmanaged and managed brains (contributed by @DaCal90).
- A page restricted only by an access rule keeps that rule's readers when a sync move takes it to a slug the rule does not cover, and the move waits while the rules over the old slug are pending or invalid.
- Timeline entries saved in the page text are carried into the moved page, so a later extraction no longer retracts them.
- Private pages stored without a git `source_path` under strict canonical-git mode are now located and carried across contact and calendar moves, while purge tombstones continue to block re-creation of purged content and true contact deletions still retire extracted facts.
- On a brain that keeps Google Contacts pages only in the database, a second contact with the same name now gets its own page instead of replacing the first contact's, and a renamed contact's memory moves to its new page instead of staying on a duplicate. A page written by hand is left alone, and a contact is refused when the file names a contact the stored page does not.
- When a contact, event or mail thread already has two live pages, sync keeps both, each with its own facts, takes, open loops and private label, instead of folding one into the other or deleting one.
- On an unmanaged brain a move renames the stored page in one step, so an interrupted sync is finished by the next one, and a deleted page at the new name keeps its own memory.
- An Apple contact's extracted facts are retired when its card changes name and again when it is deleted, so they never describe the next person with that name.
