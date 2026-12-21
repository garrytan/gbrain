---
bump: patch
important: regression
---

**Fix permanent preview mismatch errors when acknowledging flagged pages or facts that carry multiple write-gate receipts across numeric digit boundaries.**

### Fixed
- Qualified `write_gate_receipts.id` in the `ORDER BY` clauses of `activeFlagReceipts` and `applyAcknowledgeTarget` so PostgreSQL and PGLite sort receipts numerically by `BIGSERIAL` primary key rather than lexicographically by the `id::text` output alias, preventing permanent `preview_changed` refusals on multi-receipt `gbrain trust acknowledge` targets whose receipt IDs cross decimal digit boundaries (#12959, #12961, contributed by @thebergerking91 and @Masashi-Ono0611).
