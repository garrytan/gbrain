**Prevent concurrent conversation extractions and concurrent fact expirations from overwriting winning facts.**

### Fixed
- Managed conversation-fact publication now recomputes each member's frozen generation key under the per-page lock before applying, so a late batch built from an earlier snapshot is skipped with `revision_conflict` instead of expiring newer extracted facts and clearing their slot assignments (#11534, contributed by @Masashi-Ono0611).
- Unmanaged `forgetFactInFence` now gates markdown fence strikes, database body mirrors, and `writeSingleFact` supersession links on whether this call actually committed the row's expiry, so a losing concurrent supersession or withdrawal returns `already_expired` or `not_found` instead of overwriting the winning end date, context, or `superseded_by` pointer (#11529, contributed by @Masashi-Ono0611).
