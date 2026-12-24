**Your agent can now open a whole page from the short tool list that Claude Code and opencode get.**

<!-- behavior-change: default_list_shows_get_page -->

### Fixed
- When `recall` cuts a long result, it says `get_page(…) for full text`. The list `gbrain setup claude-code` registers didn't offer `get_page`, so an agent had to ask for the tool first or answer from the cut text. The list now has it, next to the seven memory verbs, `correct` and `request_tools`. Codex's list had it already. The tool reads the same pages as before.
