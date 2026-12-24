**Pinned skills no longer go missing at the start of a Claude Code or Codex session on a busy computer.**

### Fixed
- GBrain now waits up to half a second for your pinned skills when a session starts. It used to give up after 50 ms and send nothing, so the session ran without them. The limit for each message stays the same.
