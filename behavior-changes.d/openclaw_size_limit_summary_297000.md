---
kind: fix
---
When an OpenClaw chat passes the size limit you set in agents.defaults.compaction.maxActiveTranscriptBytes, GBrain's context engine now lets OpenClaw write a summary. Before, it only shortened old tool results and reported the chat as compacted, so on OpenClaw 2026.10.5 to 2026.12.8 the whole chat was sent uncached, and paid for, with every message. A chat that is already past the limit recovers after it has grown by the limit once more; to summarize it now, run openclaw sessions compact with its session key. Agents you excluded from GBrain get OpenClaw's own summaries too. Nothing changes if you never set that limit.
