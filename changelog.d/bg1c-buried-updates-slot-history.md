**Capture off-topic entity updates buried in long conversations, recover cross-entity leadership and vendor history, and close prior slot windows at unslotted state transitions.**

### Fixed
- Prioritized durable state changes, updates, and corrections about named entities ahead of routine hobby details and assistant advice in fact extraction, and added deterministic salience-preserving cap selection when a turn returns more candidates than the per-turn limit.
- Added cross-entity mention recovery in `readSlotHistory` so dated leadership, vendor, and relational facts filed under a counterpart entity slug are returned when querying the referenced entity, with strict word-boundary, extended-name, privacy, and withdrawal isolation.
- Disabled extended thinking on the short conversation slot-tagging call so thinking-by-default models no longer exhaust the 400-token output budget on reasoning tokens and leave segments untagged, skipped assistant recommendations during slot tagging, and rejected self-referential lead/vendor/manager/employer slots.
- Updated `deriveSlotEnds`, `slotWindows`, and `applySlotEnds` so unambiguous non-speculative unslotted state transitions (including reported updates attributed to `other`) close prior slotted stints cleanly instead of letting an older value span across a newer one.
