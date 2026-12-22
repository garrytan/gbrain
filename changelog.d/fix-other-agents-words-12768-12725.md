**Messages other agents wrote are no longer saved as the brain owner's words.**

### Fixed
- Claude Code agent-team messages are saved under the speaker "Another agent" in imported sessions and the conversation archive, and as an agent's words in session capture, whether or not they open with the line Claude Code adds to messages from another session. The per-prompt hook adds no context to them. A teammate's own session no longer names you as its speaker (#12768).
- A Codex thread names you as its speaker only when one of Codex's own apps opened it. Codex records `vscode` as the source for every program that uses its app-server, so threads opened by Claude Code's Codex plugin were saved as yours. Session capture now files such a thread as an agent's too (#12725).
- Pages saved before this release are not changed on their own. Importing a session file again with `gbrain transcripts ingest` corrects its page, and facts filed on you from it leave you the next time facts are extracted. A conversation archive day saved earlier keeps its old speakers until gbrain writes that day again for another reason, such as a new message in the session.

<!-- behavior-change: other_agents_words_12768 -->
