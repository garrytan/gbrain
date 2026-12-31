**In a long Claude Code session, the notice to save what matters comes before every compaction again, not only before the first.**

### Fixed
- When a session's context is about 80% full, the next prompt carries a notice telling the agent to save what matters before the conversation is compacted. GBrain looked for the last compaction in the newest 256 KB of the session file only. When more than that was written before the next prompt (tool output, screenshots), it took the session for one that had already been warned, and the notice never came again. It now reads back to the last compaction, however far that is. Sessions that are stuck this way get their next notice without any action, and so do resumed ones (#15068, reported by @thebergerking91).
- The same limit hid how full the context was when the last reply lay more than 256 KB back. That prompt now carries the notice too.
