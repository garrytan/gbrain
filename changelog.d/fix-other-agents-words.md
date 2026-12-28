**Messages other agents wrote are no longer saved as your words.**

### Fixed
- A message from a Claude Code agent-team teammate is saved under the speaker "Another agent" in imported sessions and the conversation archive, and as an agent's words in session capture. The per-prompt hook adds no context to it. A teammate's own session, where you typed nothing, no longer names you as its speaker (#12768).
- A Codex thread names you as its speaker only when one of Codex's own apps opened it. Codex records `vscode` as the source for every program that uses its app-server, so threads opened by Claude Code's Codex plugin were saved as yours. Session capture files such a thread as an agent's too (#12725).
- Pages saved before: the next archive run corrects the days it reads again, by default the last few. Import a session file again with `gbrain transcripts ingest` to correct its page. Facts filed on you from such a page leave you the next time facts are extracted from it. Older archive days keep their speakers until they are written again.

<!-- behavior-change: other_agents_words_12768 -->
