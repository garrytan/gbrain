---
bump: patch
important: data-loss
---

**Preserve Claude Code mid-turn queued prompts, tool-rejection reasons, and AskUserQuestion answers across the Dream corpus, transcripts ingest, and conversation archive (#13066, #12395, #12638).**

### Fixed

- Preserved mid-turn Claude Code `queued_command` attachments (`commandMode` set to `prompt`, human or absent origin, non-wrapper, non-meta) across both `parseTranscript` and `parseClaudeSessionFile` while keeping `interactive` ownership intact when attachment lines omit `entrypoint` and tracking accepted and excluded lines accurately in `messageRecords`, `turnShapedLines`, and `excludedUserLines` (#12395, #13066).
- Preserved genuine user tool-rejection reasons only when `tool_result.is_error === true`, the entry carries trusted host-side user-rejection provenance (per-block `tool_result_meta`, or single-block `toolDenialKind`, `permissionDecision`, exact `toolUseResult`, or `userFeedback` with no `mcpMeta` or contradictory decision), and the text matches Claude Code's anchored rejection-with-reason prefix at offset zero, stripping trailing boilerplate notes and failing closed to `[tool result]` when provenance is absent (#12638, #13066).
- Preserved `AskUserQuestion` answers only when `tool_result.is_error !== true` and `tool_use_id` joins to a preceding non-skipped assistant `AskUserQuestion` `tool_use` block (consumed once), emitting paired assistant-question and user-answer turns so assistant wording is never attributed as user speech, keeping the original `[tool result]` turn intact and preserving block chronology on mixed `[tool_result, text]` lines, and exposing `filteredMessageIds` for excluded relayed lines so existing conversation archive day pages upgrade cleanly without triggering never-shrinks holds (#12638, #13066).
- Blocked untrusted tool outputs, MCP or unverified tool errors matching the rejection prefix without trusted host-side provenance, non-`AskUserQuestion` or unjoined/replayed `tool_result` payloads, subagent sidechain records, relayed `<teammate-message>` and `<agent-message>` lead-ins, queued bare `<teammate-message>` and `<agent-message>` envelopes, and non-`queued_command` attachments from spoofing `[user]` turns in either parser (#13066).
