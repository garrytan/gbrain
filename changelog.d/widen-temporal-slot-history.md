**History queries now surface all dated changes for an entity across twenty slot dimensions and unslotted facts without hurting current-value queries.**

### Added
- Widened `SLOT_DIMENSIONS` and `slotHistoryDimension` beyond `role`, `employer`, and `location` to cover `team`, `manager`, `compensation`, `education`, `advisor`, `board`, `relation`, `status`, `plan`, `pricing`, `valuation`, `budget`, `owner`, `policy`, `deadline`, `address`, and `project`, with alias normalization and expanded state-change cues for read-time validity windows.
- Added a deterministic general temporal-history arm in `src/core/search/slot-history.ts` (`slotHistoryDimensions`, `isTemporalHistoryQuery`, and `readEntityDatedFacts`) so history, timeline, multi-dimension, typed-claim, and open-attribute queries retrieve an entity's dated stints even when facts carry no slot, while keeping current-value queries and read-policy visibility gates unchanged.
