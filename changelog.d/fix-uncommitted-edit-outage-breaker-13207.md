**Stop 5+ provider-refused meetings from stalling the coverage window and exempt pre-submission `file_database_drift` from the connector outage breaker (#13267).**

### Fixed
- Counted already-published meetings in the open coverage window (`window.done`) via `holds.succeed` and finalized holds before checking unfinished meetings in `src/core/meetings/meetings-source.ts`, so 5+ permanently refused meetings out of a larger window hold after 3 syncs instead of stalling newer meetings as a false 100% outage (#13267).
- Exempted pre-submission `file_database_drift` refusals from the source outage circuit breaker in `src/core/connectors/item-holds.ts` while keeping real upstream outages, post-submission conflicts, and mixed outages tripping the breaker, and wrote per-item failure warnings to stderr in `meetings-source.ts`.
