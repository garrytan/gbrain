REVIEWED_TREE: b0351a6f34f25f698fe247ac95755dde71f28391 /code/garrytan/gbrain
REVIEW_VERDICT: blocking=2 at=src/core/rust-engine/store-members/private-provenance.ts:188,src/core/facts/held-fact-move.ts:254

Fixtures and tests were reviewed in summary mode; generated goldens were not reviewed. No tests were run, and the checkout was not modified.

1. FIXABLE — Preserve the owner policy when checking member-page withdrawals.
   Location: src/core/rust-engine/store-members/private-provenance.ts:186–192

   `storeMemberReadPolicy` ignores `q.owner` and always constructs `readPolicyFragment`. The SQL counterpart explicitly uses `ownerReadPolicyFragment` for owners (`engine-sql/facts-trust.ts:747–748`): it bypasses the owner-only-source exclusion and evaluates derived origins against the owner's identity. These are page-policy differences, not merely the backing fact's visibility. Outside a caller record, an owner query with a valid identity and no satisfied folder rules passes this adapter, but its ordinary policy makes native `page_hidden` reject backing pages in owner-only sources or with owner-readable restricted origins. Consequently `readMemberPageWithdrawal` can return null for a withdrawal that SQL returns. This affects the pre-save withdrawal check for remote owner-page writes; background persistence deliberately runs outside caller access records. Implement the owner page policy, or refuse `owner: true` rather than returning a non-equivalent answer.

   Severity: High
   Blocks: yes

2. FIXABLE — Bound both newly typed held-page reads by the planning deadline.
   Location: src/core/facts/held-fact-move.ts:254–257

   The bounded receiver applies only to `heldMoveDue`, but this change also replaces raw reads in `heldFactTarget` and `holdingHome` with `heldTargetPageLive` and `heldEntityPageDeleted` (lines 86 and 57). `planHeldMoves` reaches both through the planning view. They fall through to `value.bind(target)` and execute through the real engine's `engineSql`, bypassing `boundedRaw` and its remaining-time check, statement timeout, and connection-wait abort signal. A lock or exhausted pool encountered during destination planning can therefore stall sync past its preparation budget instead of producing `PreparationDeadlineError`; the previous raw reads were bounded. Give all three migrated planner members the bounded executor.

   Severity: Medium
   Blocks: yes

Recommendation: Fix the owner withdrawal policy before merging because the Rust engine can silently miss withdrawals that the SQL engines enforce for owner-page saves.
