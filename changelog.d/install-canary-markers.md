**Added six HTML comment markers to `INSTALL_FOR_AGENTS.md` and a unit test guard so automated install checks keep finding each setup command when the guide is edited.**

### Added
- Marked the six install and harness setup routes in `INSTALL_FOR_AGENTS.md` with stable HTML comments (`step1-default`, `step3-claude-code-codex`, `step3-otherwise`, `release-binary`, `if-openclaw`, and `if-hermes`) and regenerated `llms-full.txt`.
- Added deterministic verification in `test/build-llms.test.ts` (run by `bun run verify`) asserting that every marker appears once, precedes an extractable shell or inline command, and matches the expected CLI or installer entrypoints.
