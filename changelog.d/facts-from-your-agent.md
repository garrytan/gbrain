**GBrain will stop working out facts from your text; your agent does it. Nothing changes yet.**

<!-- behavior-change: facts_from_your_agent -->

### Announced
- **On or after 12 January 2027 GBrain no longer reads your text by itself** to find facts, promises, events, idea snippets or opinions, or to write notes from conversations. Its built-in agent goes too (`gbrain agent run`, `submit_agent`, `gbrain book-mirror`).
- **Before that, a release turns these steps off** for everyone who hasn't switched them on. One you switched on keeps working until the removal.
- **Everything already saved stays.** GBrain keeps storing, dating, linking, finding, correcting and forgetting it.
- **Without an agent running, no new facts get picked out.** Your text is still saved and found by search.
- What to tell your agent, and how to stop the background reading today: [Facts come from your agent](docs/guides/facts-from-your-agent.md).

### Added
- Each command, setting and MCP tool that goes prints one line with the date and what to do instead. `gbrain notices mute fact_finding_moves_to_agent` hides it for MCP tools; `--quiet` hides it for commands.

#### For contributors
- A `config-key` record in `deprecations.d` can end in `*` and then covers every key under it.
