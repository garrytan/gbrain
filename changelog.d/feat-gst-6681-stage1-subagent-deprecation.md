**Deprecate the built-in public AI subagent runner with one-shot notices, read-only doctor inventory, and a verified migration guide (GST-6681 Stage 1).**

<!-- behavior-change: subagent_runner_deprecated -->

### Deprecated
- Added one-shot, muteable `subagent_runner_deprecated` notices across `gbrain agent run`, `gbrain jobs submit subagent` and `subagent_aggregator`, worker claims for public subagent jobs, `GBRAIN_PLUGIN_PATH` plugins shipping markdown subagents, MCP `submit_agent`, `agent`-scoped OAuth grants and delegation flags, and `gbrain mcp verify --delegate` while keeping all existing execution behavior unchanged.
- Registered `subagent_runner_deprecated` in both `CODES` and `NOTICE_CODES` plus `subagent_runner_retired` in `CODES` with removal policy wording set to no earlier than 30 calendar days after Stage 1 reaches `stable`.
- Kept `gbrain agent register`, read-only `gbrain agent logs`, `shell` and housekeeping jobs, internal Dream and `book-mirror` runs, direct `--bound-slug-prefixes` grants, and skillpack-only plugins silent and unchanged.

### Added
- Added the read-only `subagent_runner_migration` doctor check (`ops` category, `hygiene` priority) scanning all queues across all five nonterminal states, markdown subagent plugins, and live `agent`-scoped OAuth clients while reporting 30-day completed history as informational detail only.
- Added `docs/guides/subagent-migration.md` with pre-removal drain and cutover runbooks, resolution-verified MCP grant examples, and an honest non-equivalencies table, and updated related skills and guides.
