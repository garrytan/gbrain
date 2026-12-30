**OpenClaw's plugin store gets each stable GBrain by itself.**

### Added
- When a version becomes Stable, its OpenClaw plugin is published on ClawHub as `@gbrain/gbrain`, packed from exactly that commit and signed in through GitHub without a stored key. Stable never waits for it, a rolled-back or older version is never published, and the repository variable `OPENCLAW_AUTO_PUBLISH=off` stops it. Contributed by @Patrick-Erichsen.

### Changed
- [Connect GBrain to OpenClaw](docs/mcp/OPENCLAW.md) says how to install the plugin from ClawHub.
