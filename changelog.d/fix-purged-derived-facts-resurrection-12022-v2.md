---
important: security
---
**Purged source pages now scrub derived facts from target entity fences and prevent `extract_facts` from resurrecting them.**

### Fixed
- Strip derived fact rows from target entity page `## Facts` fences and write scoped `fact_purges` tombstones during explicit `gbrain delete --purge`, managed and unmanaged retention purges, and restore-time page-purge replay while preserving unrelated facts, multi-input derivations with surviving live inputs, and duplicate independent claims from non-purged sources (#12022).
- Queue withdrawal-mirror, Git publication, and embedding effects alongside post-commit projection rebuilds for rewritten target entity pages so both the purged page removal and target page fence scrub commit durably without failing on drifted disk files (#12022).
- Guard `extract_facts` reconciliation against `fact_purges` tombstones and purge-hidden `needs_rederive` rows (excluding trust-tier `input_lowered` marks and failing closed under restricted `needs_rederive` RLS policies) so stale, renumbered, or concurrently edited fence rows never un-expire or re-insert purged claims (#12022).
