**Generate CI-guarded CLI and MCP starter tool references and sync `docs/INSTALL.md` surface counts and keyless commands.**

### Added
- Added `scripts/generate-cli-reference.ts` and generated `docs/CLI_REFERENCE.md` directly from `docs/contracts/public-surface.json` (274 commands, 788 flags, 4 contracted `--json` fields, 558 config keys by namespace, and 957 error exit codes), linked from `docs/README.md` and guarded in `bun run regen:all --check`, `scripts/ci-doc-checks.sh`, and `scripts/run-verify-parallel.sh`.
- Added `scripts/generate-tool-reference.ts` and curated `scripts/tool-reference-notes.json` to generate `docs/mcp/TOOL_REFERENCE.md` from the live MCP registry (`OPERATION_MANIFEST`, `STARTER_OPS`, `CORE_OPS`, `STARTER_CALLABLE_PARAMS`, `STARTER_PARAM_VALUES`, `STARTER_PARAM_CEILINGS`, and `TOOL_PACKS`) while preserving long-form tool guidance, guarded in `bun run regen:all --check`, `scripts/ci-doc-checks.sh`, and `scripts/run-verify-parallel.sh`.
- Added unit tests in `test/cli-reference.test.ts` and `test/tool-reference.test.ts` proving deterministic output, complete coverage, and `--check` drift failures.

### Changed
- Regenerated `docs/mcp/TOOL_REFERENCE.md` to match the live 35-tool `starter` surface, adding the 5 missing starter tools (`correct`, `entity_timeline`, `find_conflicts`, `memory_conversation_mode`, `mute_notice`), removing 5 stale non-starter entries (`get_skill`, `get_skill_asset`, `list_brain_skillpack`, `list_skills`, `list_write_conflicts`), and documenting the 3 opt-in domain packs (`household`, `action-policy`, `skills`) and live parameter availability.
- Updated `docs/INSTALL.md` to state the live surface counts (35-tool `starter` with opt-in packs, 25-tool `core`, and 7-tool `verbs`), pass `--no-embed` on the keyless `gbrain import` follow-up, note that `gbrain models doctor` requires configured API keys, and trim redundant prose (-65 lines net).
