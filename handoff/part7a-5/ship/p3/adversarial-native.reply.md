REVIEWED_TREE: 611256c4efe2a6f35a07eceead310f94073eed5c /code/garrytan/gbrain
REVIEW_VERDICT: blocking=1 at=src/core/facts/held-fact-move.ts:257

FIXABLE — Postgres held-move planning bypasses its deadline (src/core/facts/held-fact-move.ts:255–258). The new bounded receiver overrides only `engineSql`, but `Part7FactsSqlMembers.part7FactsSql` prefers the inherited `autocommitSql` getter (src/core/engine-sql/part7-facts-facade.ts:22). Consequently, `heldMoveDue`, `heldEntityPageDeleted`, and `heldTargetPageLive` execute without `boundedRaw`'s timeout or abort signal on the real Postgres engine. With an exhausted pool or a conflicting table lock, sync now waits beyond its configured preparation budget instead of rejecting with `PreparationDeadlineError` and deferring the move. Override both executor getters with the bounded executor, or pass that executor explicitly; cover the real Postgres getter-selection path in the deadline regression test. Severity: Medium. Blocks: yes.

Coverage: Tests and fixtures were reviewed in summary mode, reducing assertion-level coverage. Generated files were skipped. No tests were run; the finding follows the production executor call chain.

Recommendation: Fix the deadline bypass at held-fact-move.ts:257 because a pool or lock wait can prevent sync from returning within its preparation budget.
