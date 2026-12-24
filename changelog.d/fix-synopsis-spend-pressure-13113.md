**`gbrain reindex --synopsis` no longer leaves pages on the title tier when the spend cap is only busy.**

### Fixed
- Each synopsis call holds its maximum cost against the run's spend cap until it finishes. When those holds filled the cap, the refused call was recorded as a malformed answer, so the page was embedded at the title tier, its job was marked completed, and later sweeps skipped it until the page changed. A page's own parallel calls could cause this at the default cap. Under a spend cap a page now sends its synopsis calls one at a time, and a refused call no longer counts as an answer (#13113).
- When other jobs' holds fill the cap, the job is delayed and starts the page again later, at most six times. It pays again for the chunks it had finished. For a page of about 1 MB (about 350 chunks) on Claude Haiku 4.5 that is at most about $3.50 per restart before prompt caching. Every restart counts against the same cap.
- Before each synopsis call, each fallback model and each embedding request, the page is checked again. Nothing more is sent once embedding or contextual retrieval is turned off, or the page is deleted, changed, excluded from embedding, put on hold for approval or being cleaned up after a fact purge. A queued job no longer sends another page that took over its page's name.

### To repair pages already stuck
- Pages stuck this way do not recover by themselves. They come back only when someone runs `gbrain reindex --synopsis --yes`, which makes paid model calls. Run it without `--yes` first to see the pages and the cost. Large pages stored in segments are included, also when a page budget stopped them part-way, and pay only for the windows that are missing.
- Older jobs did not record why a page fell back, so a page whose synopsis the model really refused is also tried once more. After that it stays on the title tier until its text changes.

Contributed by @helsinglight.
