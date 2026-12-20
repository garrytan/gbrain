---
bump: patch
---

**Add `draft_only` pre-tool send narrowing and enforced owner-terminal guards for scoped corrections.**

### Added
- Narrow send tool calls in `gbrain hook pre-tool` when `memory_moment.correction_mode` is `draft_only` across Claude Code, Codex (with one-time `gbrain policy approve <action_id>`), and OpenClaw via canonical `classifySessionOwnerScope` delegation, with zero-rule silent no-op and fail-closed `side_effects` refusal guarantees.
- Require owner-terminal authority while `policy.enforcement` is `enforced` before changing `memory_moment.correction_mode`, `brain.audience`, `access.*` tenancy keys, `gbrain access` membership or tenancy mutations, `gbrain rules retire`, or local `forget` on active scoped correction facts, and reserve `facts.scoped_withdrawn_ids` from plain config writes.
