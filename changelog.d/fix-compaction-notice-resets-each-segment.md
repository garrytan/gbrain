**The save-before-compaction notice fires again after each compaction in a long session, not just the first.**

### Fixed
- In a long Claude Code session the notice that tells the agent to `remember` what matters before a compaction could fire once and then stay silent through every later compaction, so the agent was never prompted to save again (#15068). The user-prompt lane reads only the newest part of the transcript, so once enough had been written after a compaction boundary it no longer saw the boundary and carried the warned flag across the compaction. The PreCompact hook now resets the session's pressure state at each compaction, so the next segment is warned once.

Contributed by @Barack-zero-to-one.

<!-- behavior-change: compaction_notice_resets_each_segment -->
