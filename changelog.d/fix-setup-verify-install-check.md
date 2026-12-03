**Standard setup installs now have a passing `gbrain setup verify` command, and `gbrain bootstrap verify` delegates setup-only installs cleanly.**

### Fixed
- Added `gbrain setup verify` (`--json`, `--source <id>`) to verify `gbrain setup` and `gbrain init` brains from any directory including `$HOME`, supporting repo-less write/recall round-trips with probe cleanup, truthful registered `mcp_surface` reporting, MCP wiring smoke tests, and per-turn hook checks. On a thin client (a remote brain) it probes the remote `/health` and skips the local engine, embedding and round-trip checks.
- Made `gbrain bootstrap verify` delegate setup-only installs without `--workspace` to `gbrain setup verify` while preserving full bootstrap workspace checks and explicit `--workspace $HOME` refusals.
- Updated `docs/INSTALL.md`, `docs/GBRAIN_VERIFY.md`, and `docs/guides/setup.md` to point standard installs at `gbrain setup verify`.

<!-- behavior-change: setup_verify_command -->
