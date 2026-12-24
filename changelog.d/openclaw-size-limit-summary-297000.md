**OpenClaw chats that pass their size limit get a real summary again, instead of being sent and paid for in full on every message.**

<!-- behavior-change: openclaw_size_limit_summary_297000 -->

### Fixed
- If you set `agents.defaults.compaction.maxActiveTranscriptBytes` in OpenClaw and use GBrain's context engine with folding on (the default), a chat past that limit never got a summary. GBrain only shortened old tool results in the prompt and reported the chat as compacted, while the stored chat kept its size. On OpenClaw 2026.10.5 to 2026.12.8, OpenClaw then dropped the oldest messages again on every turn, so the provider's prompt cache could not be reused and the chat was written to it again with each message. On 2026.6.1 to 2026.10.4 the chat kept growing past the limit. GBrain now hands this case to OpenClaw, which writes a summary and keeps the start of the chat the same until the next one. Installs without that setting never had the fault, and 2026.12.9 and later no longer compact because of it.
- An agent in `excludedAgentIds`, or in a workspace with `.gbrain-context-disabled`, now gets OpenClaw's own summaries. Before, GBrain refused them. Once such a chat reached the size limit, its next message failed with `gbrain_context_disabled`.
- A chat that is already past the limit recovers after it has grown by the limit once more, or right away with `openclaw sessions compact <session key>`.
