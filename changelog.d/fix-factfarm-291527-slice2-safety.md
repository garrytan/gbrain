---
bump: patch
important: data-loss
---

**Undoing a learned fact no longer erases every copy of it, and similar-looking facts and dated events are no longer merged by mistake.**

### Fixed
- `learned_undo` on a fact that has active duplicate copies is now refused. Before, it removed every copy and blocked the claim from being learned again. A remote caller is not told about copies it cannot read. Undoing a fact that has a single copy works as before.
- `learned` no longer lists the same fact several times, or lists a claim that a newer one has already ended.
- Facts whose text differs only in a sign, comparison, path case, or similar detail, such as `-5ms` and `5ms`, are kept apart when they are saved, recalled, and repaired.
- The same event on two different days is kept as two facts. A repeat on the same day, or a repeat that gives no date, is still treated as a duplicate.

### Known limits
- When two pages state the same fact, GBrain still stores it under only one of them. If that page is deleted, the fact disappears until the page is restored or the fact is extracted again from the other page. If that page is purged, the claim stays blocked even when the other page is extracted again. This release does not change either behavior.
- An event first saved without a date is stored under its page's date. Saving it again with a different date adds a second fact.
