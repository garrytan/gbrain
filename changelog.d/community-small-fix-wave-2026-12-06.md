**Eight community-reported bug fixes across synthesis prompts, callout timeline citations, bootstrap Claude hooks, propose-takes caching, mention coverage notices, Hermes transcript import, protocol conformance cleanup, and doctor sync freshness.**

### Fixed
- Dream synthesis now labels the cycle date as the processing date rather than today when summarizing an undated captured transcript (#10696, #10698).
- Inline dated citations inside Markdown callouts and blockquotes now summarize only their own line with callout markers stripped, while retiring older whole-callout rows through superseded timeline readings (#10831, #10834).
- Subprocess probes of `claude` from `gbrain bootstrap harness` and `gbrain connect --install` now pass `GBRAIN_HOOKS=0` (including resolved binary paths) so short-lived probes stop logging false `transcript_unreadable` SessionEnd heartbeats (#10849, #10851).
- `propose_takes` now hashes only the prose outside managed fences as its cache key, stopping the accept-then-repropose loop while keeping legacy full-body cache hits on unchanged fenced pages (#10763, #10764).
- Degraded `mention_index` notices now list every pending, unsettled, or failed source in chained `gbrain extract --stale --catch-up --source-id <id>` fixes so render-time routing pins no longer drop other sources (#10919, #10920).
- Hermes transcript import now strips slash-skill scaffolding using the last user-instruction marker and drops automated cron skill prompts instead of attributing skill rules to the user (#10828, #10832).
- `gbrain protocol conformance` now forgets its remaining world fact and soft-deletes its synthetic `people/conformance-<marker>` page using the revision tracked from its own writes (#10049).
- `gbrain doctor` `sync_freshness` now treats tracked uncommitted edits as pending sync work only when sync would import them (detached HEAD or `sync.include_working_tree=true`) (#10907).
