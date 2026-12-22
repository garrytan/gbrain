---
bump: patch
important: data-loss
---

**Harden conversation-fact deduplication, undo safety, and multi-page support provenance.**

### Fixed
- Prevented `learned_undo` from wiping active exact-duplicate fact clusters to zero with a permanent `fact_withdrawals` tombstone; ambiguous duplicate clusters now fail closed without leaking hidden sibling fact IDs to restricted remote callers, while explicit semantic withdrawal of a single fact keeps tombstone protection and a dedicated `retireDuplicateFact` helper retires surplus rows via supersession without creating tombstones.
- Collapsed exact duplicate facts and applied `applySlotEnds` in both `deriveFactLearningItems` and `readLearned` so the learning queue never surfaces duplicate or already-ended claims, while marking collapsed sibling ledger rows shown together.
- Preserved multi-page and multi-window support provenance inside `facts.write_origin.support_evidence` during conversation-fact publication so deduplicating or deleting one supporting page or window transfers ownership to the surviving page or window instead of losing an active fact, and retracts cleanly once all supporting sources are removed. Support survives deleting and restoring a page, follows a renamed page, and lowers the trust of facts derived from a claim that moves to a less trusted page.
- Applied the `#11165` exact-dedup veto guard across write-time and read-time exact-fingerprint matching (preserving negated, polarity, comparison, directional, status, and numeric-unit contrasts) and kept `kind='event'` facts on distinct UTC calendar days separate while still deduplicating same-day repeats.
