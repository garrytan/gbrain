**gbrain no longer fills thin pages itself, because it could replace what you wrote with whatever the model answered; your agent does it now and keeps your lines.**

<!-- behavior-change: thin_page_filling_removed_13874 -->

### Removed
The model's answer replaced the whole text of a page, so a question or an apology from the model could end up where your own notes had been (#13874). Reported by @DaCal90. What goes away, and what to use instead:
- `gbrain enrich` and `gbrain jobs submit enrich`: ask your agent. `gbrain learned` names the thin pages. An old `gbrain enrich` call answers with one line that says so. `gbrain jobs submit enrich` doesn't: on Postgres it still queues a job and exits 0, on PGLite it stops with `no_worker`, and only the job itself answers `feature_removed`. Remove both from your scripts and cron jobs.
- The nightly `enrich_thin` step, which ran only if you had switched it on, and its `cycle.enrich_thin.*` settings. Saved settings do nothing and don't disturb the nightly cycle. If the step was switched on, GBrain tells you once.
- A run over hundreds of pages at once: nothing replaces it.

Your pages and facts all stay, pages it already filled included. A job still in the queue finishes without doing anything.

### Changed
- `gbrain learned` names up to five thin pages of people and companies you are in touch with, with or without a model key, and suggests that your agent fills them in from your notes. How: [Fill a thin page from your notes](docs/guides/enrichment-pipeline.md#fill-a-thin-page-from-your-notes).
- If a page lost your text, `gbrain history <slug>` lists its earlier versions and `gbrain revert <slug> <version> --force` brings one back.
