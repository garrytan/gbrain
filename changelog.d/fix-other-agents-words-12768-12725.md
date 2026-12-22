**Messages other agents wrote are no longer saved as the brain owner's words.**

### Fixed
- Claude Code agent-team messages are left out of imported sessions, the conversation archive, session capture and the per-prompt hook, whether or not they open with the line Claude Code adds to messages from another session. A teammate's own session no longer names you as its speaker (#12768).
- A Codex thread names you as its speaker only when one of Codex's own apps opened it. Codex records `vscode` as the source for every program that uses its app-server, so threads opened by Claude Code's Codex plugin were saved as yours. Session capture now files such a thread as an agent's too (#12725).
- Pages saved before this release are not changed on their own. Importing a session file again with `gbrain transcripts ingest` corrects its page, and facts filed on you from it leave you the next time facts are extracted. A conversation archive day saved earlier stays as it is unless its session adds a message to it.

<!-- behavior-change: other_agents_words_12768 -->
