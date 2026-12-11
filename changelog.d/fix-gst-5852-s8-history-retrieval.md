**Fix multi-version history retrieval in the query facts block so chronological range phrasings, un-dated history queries, partial stint chains, unbacked entities, and cross-entity transitions surface every readable stint.**

### Fixed
- Exempt chronological range endpoints (such as "from oldest to newest", "earliest to latest", "first to current", and "most recent first") from the current-value veto while keeping strict current-value queries blocked from ended facts.
- Recognize guarded un-dated history, ordering, progression, and plural-dimension cues without firing on present-tense or technical queries.
- Emit distinct slotted stint heads and unslotted or cross-entity Tier-1 stints ahead of same-value restatements on unbounded history queries so repeated stale mentions cannot crowd out distinct stints inside the facts-block budget.
- Emit bounded Tier-2 entity-dated fallback rows (up to 8) on unbounded partial stint chains while keeping point-in-time queries unchanged and strictly honoring narrowed functional scopes and read-policy filters.
- Fall back to an unambiguous read-policy-checked unbacked entity key in `collectFactCandidates` when no entity page exists, preserving all visibility, trust, quarantine, withdrawal, and source-isolation guards.
- Enable cross-entity mention recovery on general single-entity history queries, widen leadership, employer, location, and vendor fact cues, and allow `lead`/`role` and `location`/`address` sibling dimensions on unbounded history reads.
