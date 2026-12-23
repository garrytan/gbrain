---
important: data-loss
---
**Facts you confirm or save with `remember` stay when the page they came from changes, is deleted or is purged (#13276).**

### Fixed
- **Confirmed facts:** an edit, a deletion or a new message in a Slack day no longer removes a fact you confirmed with `gbrain trust confirm`, or replaces it with an unconfirmed copy. The same goes for facts from meetings.
- **Deleted and purged pages:** a confirmed fact used to disappear with the page it was read from. It now stays readable when that page is deleted, and the purge 72 hours later leaves it alone. Only `gbrain forget`, or purging the page the fact is filed on, removes it. `gbrain delete --purge` and `gbrain pages purge-deleted` list the facts they kept as `kept_facts`, leaving out any the caller may not read.
- **Remembered facts:** when gbrain had already extracted the same fact, `remember` answered `duplicate` and saved nothing, so the fact disappeared with the next edit. Your fact now replaces the extracted one with the same visibility, and the answer is `superseded` with `superseded_fact_id`. A typed claim on the old fact is kept.
- **Corrections:** when `remember` replaces a fact, every other copy with exactly the same words about the same subject ends with it, so `recall` no longer shows the old and the new fact side by side. A copy you confirmed stays when an agent makes the correction, and other people's connections end only the copies they can read.
- **Restored backups:** restoring a backup made before a purge used to remove a confirmed fact that came from the purged page. It now stays, unless it was private when the page was purged and public in the backup.
- **Edited notes:** when an agent edits the note a confirmed fact came from, the fact keeps your confirmation. Before, it lost it and went with the next purge.
- **New reads:** `gbrain extract-conversation-facts` keeps the facts you confirmed and doesn't store a second copy next to them.
- **Pages that aren't open to everyone:** a public fact you confirmed still ends when the Slack channel or meeting it came from becomes private, and when a page with limited readers is purged, as before. A private one stays, and so does a fact you saved with `remember`.

Facts removed before this release don't come back on their own. `gbrain recall --include-expired` lists them, and `remember` saves one again.

<!-- behavior-change: user_owned_facts_13276 -->
