**Your own agent finds what you marked private.**

Before, an agent set up with `gbrain setup claude-code` or `codex` could save a private page and then not find it again, because its connection belonged to nobody.

### What you'll notice
- On a brain only you use, setup names you its owner and ties that one connection to you.
- If the brain already holds private pages or facts, setup says how many and asks first. It also asks when the brain's owner isn't your login name, or when other connections can use it. Say yes with `--as-owner`, or no with `--no-stdio-member`.
- Nothing changes where OpenClaw, Hermes or a Claude Code chat-channel plugin is installed, because other people may talk to those agents.

### To get this
- On an existing install, quit the sessions that use gbrain and run `gbrain setup claude-code` (or `codex`) once more in a terminal.

<!-- behavior-change: setup_ties_owner -->
