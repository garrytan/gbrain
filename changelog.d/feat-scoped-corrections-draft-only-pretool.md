---
bump: patch
---

**Add `draft_only` pre-tool send narrowing in `gbrain hook pre-tool` for scoped owner corrections.**

### Added
- Narrow mapped send tool calls in `gbrain hook pre-tool` when `memory_moment.correction_mode` is `draft_only` across Claude Code, Codex (with one-time `gbrain policy approve <action_id>`), and OpenClaw via canonical `classifySessionOwnerScope` delegation, with zero-rule silent no-op and fail-closed refusal guarantees.
- Reserve `facts.scoped_withdrawn_ids` from plain config writes, validate `memory_moment.correction_mode` values, and require an interactive owner terminal to change `memory_moment.correction_mode` while `policy.enforcement` is `enforced`.
