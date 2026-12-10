**Fix graduation tombstone resume, concurrent index migration readiness, hold sighting merges, extraction checkpoints, git census totals, graph health score errors, and shadow seed commands.**

### Fixed
- Made `gbrain migrate --resume` write a missing graduation tombstone when the manifest already reached `graduated` and the renamed `.graduated-<run_id>` datastore exists, clearing `doctor` `graduation_interrupted` and reporting `--resume` from `migrate --status` until the tombstone is written (#11387, GST-6193).
- Made `buildIndexOnline` throw by default when PostgreSQL reports an invalid index still being built by another session, keeping `v267` and sibling online-index migrations (including `v257`) pending until the competing build finishes while callers that inspect `building` opt in via `reportBuilding` (#11395, GST-6193).
- Grouped identical bound quarantine holds by their full content tuple in migration `v333` before selecting keepers, so an earlier differing hold no longer splits later identical hold sightings (#11397, GST-6193).
- Checked the abort signal after each extraction callback in `runSegmentedBackstop`, keeping cancelled zero-insert windows `partial` and replayable while clean empty extractions still settle once (#11391, GST-6193).
- Bound paid-reextract memos in `recordReextractMemo` to the version hash recorded on inline terminal audit facts rather than the page hash read afterward, so concurrent edits stay eligible for extraction (#11394, GST-6193).
- Included live pages waiting for re-derivation in `sources git-gap` `live_pages` totals and complete text output while keeping them excluded from comparison, and aligned doctor `censusWindow` formatting (#11390, GST-6193).
- Isolated `graph_coverage` and `brain_score` error handling inside doctor's `graphCoverageEntry` so an entity census query failure no longer suppresses a separately readable brain score (#11392, GST-6193).
- Checked `--skip-disk-check` before opening the temporary `.seed-plan-*` sizing store in `gbrain engine shadow seed`, letting skipped-estimate runs open the destination store directly (#11393, GST-6193).
- Updated `gbrain engine shadow status` to advise `gbrain engine shadow seed --reseed --yes` after an interrupted retirement instead of the plain `seed` command that refuses with `reseed_interrupted` (#11396, GST-6193).
