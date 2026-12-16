**OpenClaw users can now install a standalone zero-dependency, zero-Bun GBrain plugin that runs one shared local HTTP memory server without PGLite lock contention across concurrent sessions.**

### Added
- Add `packages/openclaw-plugin/` (plugin id `gbrain`, Preview), a standalone OpenClaw `>= 2026.12.1` code plugin that installs the attested `gbrain` release binary when missing, initializes a keyless local PGLite brain when none exists, runs one supervised loopback HTTP MCP server with the 25-tool core memory surface, mints one per-profile `read,write` key, and wires a fail-closed owner-session brain-first prompt hook.
- Extract pure `src/core/setup/brain-first-text.ts` so the plugin and `gbrain setup` share the exact brain-first reminder text with zero drift.
- Extend `scripts/bench/install-to-first-value.ts --harness openclaw` to prove isolated clean-host installation, concurrency across 8 simultaneous HTTP sessions, and planted-bug stdio lock-contention detection on a Bun-free `PATH`.

### Changed
- Reorganize `docs/mcp/OPENCLAW.md` around the two OpenClaw tiers (Tier 1 Preview ClawHub plugin and Tier 2 `plugins/gbrain-context-engine`) plus manual `openclaw mcp` fallback and `>= 2026.12.1` generic MCP notes.
- Remove stale root `prepublish:clawhub` and `publish:clawhub` scripts from `package.json` and extend `scripts/ci-manifest-diff.sh` and `scripts/ci-dependency-audit.sh` to cover `packages/openclaw-plugin/`.

### Fixed
- Teach `src/core/setup/turn-hook-check.ts` to recognize the new `gbrain` plugin alongside `gbrain-turn-rule` and `gbrain-context-engine`.
- Fix `scripts/ci-openclaw-mcp.sh` for OpenClaw `>= 2026.12.10` by separating stderr compile-cache notices from JSON stdout and accepting redacted `DATABASE_URL` output in `openclaw mcp show --json`.
