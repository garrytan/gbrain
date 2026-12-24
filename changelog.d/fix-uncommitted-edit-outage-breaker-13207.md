---
important: data-loss
---
**Stop 5+ provider-refused meetings or locally edited connector files from stalling the coverage window as a false source outage (#13267, #13499).**

### Fixed
- Counted already-published meetings in the open coverage window (`window.done`) via `holds.succeed` and finalized holds before checking unfinished meetings in `src/core/meetings/meetings-source.ts`, so a failing subset (5+ refused meetings) of a larger window holds after 3 syncs and closes the window instead of stalling newer meetings as a false 100% outage (#13267).
- Exempted pre-submission local-file edit refusals (`file_database_drift` and `revision_conflict` without a `writeRequest`) from the source outage circuit breaker in `src/core/connectors/item-holds.ts` while preserving `revision_conflict`'s `transient` backoff class, so on unmanaged Git sources 5+ locally edited meeting or Slack files keep their notes, hold after 3 runs, never block newer meetings or days, and automatically catch up once local edits are resolved — while real upstream outages, post-submission conflicts, and mixed outages still trip the breaker (managed Git sources still abort on `source_changed`, unchanged from `master`; #13267, #13499).
