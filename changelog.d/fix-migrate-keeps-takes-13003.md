---
important: data-loss
---
**`gbrain migrate --to pglite` no longer leaves your takes and grades behind.**

### Fixed

- Moving a brain to PGLite now copies takes with their grades, trust levels and vectors, along with the evidence, horizons, domains, drift decisions, proposals and nudges recorded against them. Before, none of it was copied. Takes written in a page came back later without their grades, and takes that existed only in the database were gone from the new brain. The same applies to `--to postgres` on Windows or with `migrate.graduation` turned off. (#13003)
- A take that a purge had hidden, or that only the owner may see, stays hidden on the new brain. Takes are copied last, right before the switch, so a move that fails earlier leaves none there.
- If the new database refuses a take, the move names it, copies no takes, and keeps you on the old brain.
- Running the move again after a failed one now copies pages that changed in between, or got a new tag, timeline entry or piece of raw data. Before, the new brain kept the older version, even if you had made the page private since. Tags and raw data you removed in between are gone from the new brain too. It also copies pages the new database lost. A page that changed only in the new database keeps its changes. One that changed in both is named and left as it is, and the move stops there.
- A failed move that you run again no longer continues into a different database that is at the same path now, which could delete that database's facts. After a failed move by an older release gbrain can't tell the two apart, so it asks for `--force` and starts over. It also never replaces takes, grades or proposals that are already in the new database, and never deletes a fact, open loop, muted sender or attachment that only the new database has. It stops and tells you instead. That also happens when a move stopped at the switch itself, and `--force` then starts over.
- If you purge something while a move runs, or between a failed move and the next one, gbrain doesn't switch to a database that may still have it. It says so, and `--force` starts over.
- `--force` now clears everything the old contents of the new database left behind, including privacy marks that could hide or expose copied rows. If it stops halfway, the next run copies every page again.

### Changed

- A brain with takes is refused, before anything is copied, when moving it could show a take to more people. That is the case when the brain has other members, when the new database ignores older spellings of the privacy label, when a page with takes is private because of a folder rule, or when its database isn't up to date. The message says which one and what to do.
- A target database that already holds facts, attachments, takes, proposals, open loops or review history is refused unless you pass `--force`. If gbrain can't check the target, it stops instead of assuming it is empty.
- Takes on a deleted page stay behind with the page, and the summary says how many.
- If a move was interrupted and you run it again, check the new brain before you rely on it. Pages you deleted from the old brain since the first run can still be there, settings you removed still apply, and changes made only in the new brain can be gone. `--force` starts over and avoids the first of these.
