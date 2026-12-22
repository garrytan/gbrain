**`gbrain reindex --synopsis` no longer leaves pages on the title tier when the spend cap is only busy.**

### Fixed
- Each synopsis call holds its maximum cost against the run's spend cap until it finishes. When those holds filled the cap, the refused call was recorded as a malformed answer, so the page was embedded at the title tier, its job was marked completed, and later sweeps skipped it until the page changed. A page's own parallel calls could cause this at the default cap. A call that finds the cap full now waits its turn before it is sent (#13113).
- A call waits for the page's own calls to finish, and up to 30 seconds for another job's. The page keeps what it has already paid for meanwhile. Nothing is sent if embedding or contextual retrieval is turned off, or the page is deleted, changed, excluded from embedding, put on hold for approval or cleaned up after a fact purge, during the wait. If other jobs keep the cap full longer than that, the job is delayed and starts the page again, at most six times, and pays again for the chunks it had finished. For a page of about 1 MB (about 350 chunks) on Claude Haiku 4.5 that is at most about $3.50 per restart before prompt caching. The cap works as before. It counts in whole cents, so `--max-usd 0.005` is a cap of 1 cent. It is checked before each call against what earlier calls really cost, so the last call can take a run past the cap by at most that call's own cost (about 1 cent for a synopsis on Haiku 4.5).

### To repair pages already stuck
- Pages stuck this way do not recover by themselves. They come back only when someone runs `gbrain reindex --synopsis --yes`, which makes paid model calls. Run it without `--yes` first to see the pages and the cost. Large pages stored in segments are included, also when a page budget stopped them part-way, and pay only for the windows that are missing.
- Older jobs did not record why a page fell back, so a page whose synopsis the model really refused is also tried once more. After that it stays on the title tier until its text changes.

Contributed by @helsinglight.
