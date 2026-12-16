**Attribute dead fact-extraction destination refusals and warn truthfully in doctor regardless of age or volume.**

### Fixed
- Made `gbrain doctor --only facts_extraction_health` warn on every unresolved dead or failed `facts-absorb` job regardless of age or the 24-hour incident threshold, while ignoring falsely superseded `skipped` or partially refused completions and resolving destination targets retroactively from `persistence_requests` via `originalRequestId` (GST-6991).
- Attributed managed fact-extraction destination refusals (`canonical_file_missing`, `file_database_drift`, and related destination write failures) onto structured job refusal metadata, `minion_jobs.error_text`, and `ingest_log` entries while redacting all slugs, paths, and cross-source details on `remote: true` doctor responses (GST-6991).
