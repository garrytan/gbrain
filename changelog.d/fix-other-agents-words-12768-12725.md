**Messages other agents wrote are no longer saved as the brain owner's words.**

### Fixed
- Claude Code agent-team messages are left out of imported sessions, the conversation archive, session capture and the per-prompt hook, whether or not they open with the line Claude Code adds to messages from another session. A teammate's own session no longer names you as its speaker (#12768).
- A Codex thread names you as its speaker only when one of Codex's own apps opened it. Codex records `vscode` as the source for every program that uses its app-server, so threads opened by Claude Code's Codex plugin were saved as yours (#12725).
- Conversation archive pages saved with the wrong speaker are corrected once by the maintenance pass while their session files are still on disk. A page you deleted is not brought back, and a corrected page that was in semantic search is embedded again by the next embed run. Pages from `gbrain transcripts ingest` are corrected when you import those files again. A page whose session file is gone stays as it was. Facts already filed on you from a corrected page leave you the next time facts are extracted from it.

<!-- behavior-change: other_agents_words_12768 -->
