**On a new brain only you use, your own agent now finds what is marked private, and agents know when to use the mark.**

### Changed
- `gbrain setup claude-code` and `gbrain setup codex` name you the owner of the brain they create and tie the agent's connection to you. Before, the agent got "page not found" for private pages, even for ones it had just saved.
- On a brain you already have, nothing opens by itself. Setup prints a note, and `gbrain setup claude-code --as-owner` (or `codex`) is your yes.
- Setup never does this where OpenClaw, Hermes or a Claude Code chat-channel plugin runs, or on a brain with other members. `--no-stdio-member` keeps the old behavior.
- The MCP server's instructions tell every agent that writes when to mark something private and when to leave it open. GBrain still never guesses. A short guide for people is in `docs/guides/privacy.md`.

<!-- behavior-change: setup_own_agent_reads_private -->
