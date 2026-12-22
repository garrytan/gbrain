---
important: data-loss
---
<!-- behavior-change: purge_fact_checks_every_place -->
**Purging a fact now deletes its linked timeline rows for good, and says `incomplete`, naming the places, whenever its wording may still be readable.**

### Fixed
- `gbrain forget <id> --purge` and a restore's purge replay delete timeline rows linked to the fact (detail `fact_id=<id>`) and refresh the affected pages' search text. Before, those rows stayed readable. Extracting or rewriting a page that still carries the entry no longer files the row again.
- Renaming a page no longer lets a purged fact come back. The purge now follows the page to its new name, so extracting an old copy of the page, or saving the fact again there, is refused as before.
- A fact purge reports `complete` only after reading every place in the fact's source that can hold its wording, and finding none. That covers pages, trashed pages, saved versions, search chunks, write records, queued writes, stored segments and the source's Markdown files. Otherwise it reports `incomplete` (exit 75) and names where the wording may still appear, or what could not be checked, without repeating the purged text.
- `gbrain backup restore` and `gbrain beliefs replay-purges --apply` follow the same rule for replayed purges. They exit 75 and name the places, and `gbrain doctor` keeps warning. When the backup never held the fact, they say so and stay open until you check the text with `--match`.
- A purge refuses with `revision_conflict` when a linked timeline row appears after the preview, instead of deleting a row you were not shown.

### Added
- `gbrain forget --purge --status --request-id <id> --match "<the fact's text>"` searches every place again. GBrain does not keep purged wording, so you supply it.

### Known limits
- If the same statement is saved as a separate fact about someone else, that fact stays. The receipt names who it is about and doesn't count it as leftover wording.
- A page renamed after a purge by an earlier version is not covered under its new name.
- Purge does not yet remove a linked entry's text from page text, saved versions or write records. Purging a fact that has one therefore ends `incomplete`. A follow-up will remove that text, matching only the exact `fact_id=<id>`.
- A purge made by an earlier version now shows `incomplete` in `--status` until you check it with `--match`, because that version never searched every place.
- Restoring an archive into the Rust engine does not run this check.
