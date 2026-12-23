---
important: data-loss
---
**Stop 5+ provider-refused meetings or locally edited connector files from stalling the coverage window as a false source outage (#13267, #13499).**

### Fixed
- Counted already-published meetings in the open coverage window (`window.done`) via `holds.succeed` and finalized holds before checking unfinished meetings in `src/core/meetings/meetings-source.ts`, so 5+ permanently refused meetings out of a larger window hold after 3 syncs instead of stalling newer meetings as a false 100% outage (#13267).
- Exempted pre-submission local-file edit refusals (`file_database_drift` and `revision_conflict` without a `writeRequest`) from the source outage circuit breaker in `src/core/connectors/item-holds.ts` and classified them as `content` holds, so 5+ locally edited meeting or Slack files keep their notes, hold after 3 runs, and never block newer meetings or days while real upstream outages, post-submission conflicts, and mixed outages still trip the breaker (#13267, #13499).
