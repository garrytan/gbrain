**Trimmed the `starter` MCP tool surface from 44 default-served tools down to 35 pure-memory, discovery, and agent-lane tools, moving household, action-policy, and skill-management operations into opt-in packs loaded through `request_tools`.**

<!-- behavior-change: starter_surface_opt_in_packs_gst4984 -->

### Added
- Added opt-in MCP tool packs (`household`, `action-policy`, and `skills`) discoverable in `request_tools {}` and loadable per stdio session through `request_tools {"pack":"household"|"action-policy"|"skills"}` without widening the session to the full 198-tool catalog.
- Updated stdio hidden-tool hints to offer targeted `request_tools {"pack":"..."}` fixes whenever a caller invokes a household, action-policy, or skill-management tool before loading its pack.

### Changed
- Trimmed `STARTER_OPS` by moving 14 non-memory tools out of the default `starter` surface (`household_due`, `at_risk`, `policy_check`, `log_action`, `get_action`, `list_skills`, `get_skill`, `list_brain_skillpack`, `get_skill_asset`, `put_skill`, `delete_skill`, `join_brain`, `sync_brain_skills`, and `leave_brain`), lowering fresh keyless `gbrain serve --surface starter` overhead from 24,479 model-visible chars (5,576 tokens) to 18,745 chars (4,280 tokens) while keeping `verbs ⊂ core ⊂ starter ⊂ full` and leaving `full` unchanged.
- Tightened the starter schema-budget ceilings in `test/mcp-schema-budget.test.ts` to lock in the reduced footprint and updated `gbrain skillpack scaffold --stub` preflight warnings for `starter`.
