**Attribute dead fact-extraction destination refusals and warn truthfully in doctor regardless of age or volume.**

### Fixed
- Made `gbrain doctor --only facts_extraction_health` warn on every unresolved dead or failed `facts-absorb` job regardless of age or the 24-hour incident threshold, ignoring falsely superseded `skipped` or partially refused completions, resolving destination targets retroactively from `persistence_requests` including housekeeping-compacted committed follow-up batches, and falling back per row when `persistence_requests` is absent (GST-6991).
- Attributed managed fact-extraction destination refusals (`canonical_file_missing`, `file_database_drift`, and deterministic destination write refusals) onto structured job refusal metadata, `minion_jobs.error_text`, and `ingest_log` entries, dead-lettering them immediately in PGLite `facts-absorb` drain while redacting all slugs, paths, and cross-source details on `remote: true` doctor responses (GST-6991).
