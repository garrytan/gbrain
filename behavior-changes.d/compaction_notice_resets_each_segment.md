---
kind: fix
---
In a long session, the save-before-compaction notice could fire once and then stay silent through later compactions, so the agent was not prompted to save new decisions and open threads before they were compacted away. The PreCompact hook now resets the session's pressure state at every compaction, so each compaction segment is warned once, as the core-memory guide already describes. You may see the notice more often in a long session; it still appears at most once per segment.
