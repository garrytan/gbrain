**gbrain no longer fills thin pages itself, because it could replace what you wrote with whatever the model answered; your agent does it now and keeps your lines.**

<!-- behavior-change: thin_page_filling_removed_13874 -->

### Removed
- The `enrich` command, the `enrich_thin` step of the dream cycle, the `enrich` background job and the `cycle.enrich_thin.*` settings. The model's answer replaced the whole text of a page, so a question or an apology from the model could end up where your own notes had been (#13874). Your pages and facts all stay, pages it already filled included. A job still in the queue finishes without doing anything. Remove the `enrich` command from your scripts and cron jobs. Reported by @DaCal90.

### Changed
- `gbrain learned` names up to five thin pages of people and companies you are in touch with, with or without a model key, and suggests that your agent fills them in from your notes. How: [Fill a thin page from your notes](docs/guides/enrichment-pipeline.md#fill-a-thin-page-from-your-notes).
- If a page lost your text, `gbrain history <slug>` lists its earlier versions and `gbrain revert <slug> <version>` brings one back.
