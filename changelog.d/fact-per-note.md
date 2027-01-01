---
important: data-loss
---
**A fact that two notes state stays when you delete one of them.**

<!-- behavior-change: fact_stays_while_a_note_states_it_13291 -->

### Fixed
- **Deleting an old note took facts that a newer note still states.** GBrain stores such a fact once, and it only knew the note it had read first. If you replaced a March note with a June note that says the same, `recall` lost the fact at once or after the next `gbrain dream`, and 72 hours later it was erased from the person's page. Now GBrain also remembers which other notes state the fact. When the first one goes, the fact passes to one that is still there. The order doesn't matter, and neither does how the notes change: in GBrain, in Git, or in a brain without files.
- **The same for conversations.** When you import a long chat again and GBrain splits it into smaller parts, or a conversation no longer says something that another one does, the fact stays.
- **The same for Slack, messages and meetings.** When two days state a fact and the first message is edited or deleted there, the fact stays as long as the other day states it.
- After `gbrain migrate` to another database, GBrain still knows which notes state a fact.
- `gbrain delete --purge` takes back only what the purged note alone states. To remove a fact wherever it is stated, use `gbrain forget <id> --purge`.
- A fact never becomes more open this way. It stays with the same readers, and what only a private note still states is shown to you alone.

**Do you get back what was lost?** Not by itself. A note that GBrain read before this update isn't recorded as a second place for the fact, until it is read again. If you deleted the other note less than 72 hours ago, `gbrain restore <slug>` brings the fact back. After that, the cleanup has kept a copy of the page: `gbrain pages kept`.

Contributed by @DaCal90
