**An OpenClaw plugin that gives an agent GBrain without Bun, an API key, a server or a login.**

### Added
- `packages/openclaw-plugin`: OpenClaw's agent can save and find notes in GBrain right after the plugin is installed. It uses the GBrain already on the machine, or downloads and checks the stable release, and creates a local brain when there is none. It isn't on ClawHub yet, so OpenClaw's Plugins page doesn't offer it; docs/mcp/OPENCLAW.md shows how to build it from a checkout. It needs OpenClaw 2026.12.18 or newer. Contributed by @obviyus and @Patrick-Erichsen.
- It works beside an existing GBrain. An OpenClaw that already has a `gbrain` MCP server keeps using it. While Claude Code or `gbrain serve --http` has the local brain open, the plugin asks that program, but only in the owner's own chat.
- In a group chat, or when someone else is talking to the agent, the plugin never returns a page marked private.
- `GBRAIN_CALL_SERVE_PROVIDERS=1` lets `gbrain call query`, `search` and `recall` answer through a running `gbrain serve` whose provider keys differ from this shell's. Other settings must still agree. The plugin uses it, so it works beside a Claude Code session that has a key.

### Changed
- `bun run pack:openclaw-plugin <folder>` replaces the `prepublish:clawhub` and `publish:clawhub` scripts, which packed the whole repository.
