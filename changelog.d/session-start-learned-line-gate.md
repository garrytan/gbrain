**Starting a Claude Code or Codex session is about 100 ms faster when GBrain learned nothing new overnight.**

### Fixed
- Since 24 December, every session start planned a large count query for the "Nightly learning" line, also when nothing was waiting. On a busy machine that could use up the time the start has, and the session began without GBrain's context. GBrain now checks first whether anything is waiting.
