**`gbrain reindex --synopsis` no longer leaves pages on the title tier when the spend cap is only busy.**

### Fixed
- Each synopsis call holds its maximum cost against the run's spend cap until it finishes. When those holds filled the cap, the refused call was recorded as a malformed answer, so the page was embedded at the title tier, its job was marked completed, and later sweeps skipped it until the page changed. A page's own parallel calls could cause this at the default cap. The page now waits for its own calls and finishes them one at a time, and holds from another job delay the job as intended (#13113).
- Pages already stuck this way are queued again by the next `gbrain reindex --synopsis --yes`, including large pages stored in segments. Nothing is spent until you run it. A page whose synopsis the model really refused is tried at most once more, because older jobs did not record the reason. After that it stays on the title tier until its text changes.

Contributed by @helsinglight.
