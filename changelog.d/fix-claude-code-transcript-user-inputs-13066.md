---
bump: patch
important: data-loss
---

**Preserve Claude Code mid-turn queued prompts, tool-rejection reasons, and AskUserQuestion answers across the Dream corpus, transcripts ingest, and conversation archive (#13066, #12395, #12638).**

### Fixed

- Preserved mid-turn Claude Code `queued_command` attachments (`commandMode` set to `prompt`, human or absent origin, non-wrapper, non-meta) across both `parseTranscript` and `parseClaudeSessionFile` while keeping `interactive` ownership intact when attachment lines omit `entrypoint` and tracking accepted and excluded lines accurately in `messageRecords`, `turnShapedLines`, and `excludedUserLines` (#12395, #13066).
- Preserved genuine user tool-rejection reasons only when `tool_result.is_error === true` and the text matches Claude Code's anchored rejection-with-reason prefix at offset zero, stripping trailing boilerplate notes and ignoring bare rejections, empty reasons, and synthetic clarify prompts (#12638, #13066).
- Preserved `AskUserQuestion` answers only when `tool_result.is_error !== true` and `tool_use_id` joins to a preceding non-skipped assistant `AskUserQuestion` `tool_use` block (consumed once), keeping the original `[tool result]` turn intact and emitting a follow-up user turn so existing conversation archive day pages upgrade cleanly without triggering never-shrinks holds (#12638, #13066).
- Blocked untrusted tool outputs, non-error spoofed rejection text, non-`AskUserQuestion` or unjoined/replayed `tool_result` payloads, subagent sidechain records, and non-`queued_command` or wrapper attachments from spoofing `[user]` turns in either parser (#13066).
