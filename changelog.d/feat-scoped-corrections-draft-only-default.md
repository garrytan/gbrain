---
bump: patch
---

**Default `memory_moment.correction_mode` to `draft_only` on eligible personal brains and inject pre-budget turn-context citations.**

<!-- behavior-change: memory_moment_correction_mode_default_draft_only -->

### Changed
- Change `DEFAULT_CORRECTION_MODE` from `off` to `draft_only` so eligible personal brains on fresh and upgraded installs enforce owner-confirmed scoped corrections automatically while keeping zero-rule brains a silent no-op and honoring explicit `off` or `shadow` overrides.
- Restrict hot-memory `rule_meta:v1` suppression to personal brains in `draft_only` mode so shared or team brains (`brain.audience`) keep existing hot-memory behavior intact.
- Wire owner-direct turn-context citation assembly (`draft-only-citation.ts`) with pre-budget byte reservation directly beneath `TURN_CONTEXT_ENVELOPE`, zero-rule short-circuiting (`skip_tenancy_when_no_rules`), and live `ownerSession` forwarding from `assembleScopedTurn`.

### Fixed
- Allow wildcard `action_class === '*'` single-target send rules with an explicit send signal to narrow matching outbound sends in `draft-only-narrow.ts`, and forward caller `now` timestamps from `hook-serve.ts` into `resolveOwnerDirectRules`.
- Bump OpenClaw skill-resolver plugin code version to 20 so hosts upgrade to the updated `policyGuard` (using `guardAgentIdOf` with consistent bare-`main` resolution, omitting fabricated `agent_id` on unprefixed keys, and placing conflicting `event.sessionKey` first in a 9-slot `lineage_keys` cap), reject flag-only values on `gbrain config set memory_moment.correction_mode`, and update the outdated OpenClaw plugin doctor message.
