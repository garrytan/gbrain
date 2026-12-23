### Added

- **Your agent can say whether a memory helped.** When gbrain volunteers pages for a conversation, `volunteer_context` now also returns an id and one short line asking for a report. The agent can answer with the new `memory_outcome` tool or `gbrain memory-outcome <id> <used|knew|no_change|outdated> [slug]`, and `gbrain volunteer-context --stats` shows how many memories were delivered, answered and left unknown, with the count of each answer. Calling a memory outdated only records the report: it does not change, hide or down-rank the page. Only the connection that got the memory can report on it, answers stay in your own database, and no model is called. On by default; turn it off with `gbrain config set context.memory_outcomes false`. See [Did it help?](docs/guides/push-context.md#did-it-help).

<!-- behavior-change: memory_outcome_gst7076 -->
