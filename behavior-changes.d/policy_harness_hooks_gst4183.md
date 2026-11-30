---
kind: add
---
With gbrain policy enforce enforced, gbrain can now gate the outside actions your agent runs through its harness's own tools. gbrain's OpenClaw plugin checks each tool call before it runs (the Claude Code and Codex hooks get their install command, gbrain policy setup, in the next release): a mapped call (a send, spend or publish tool from another MCP server, or gbrain delete --purge in a shell) is refused when the policy denies it and asks when a rule asks; Codex cannot ask, so it blocks with a reason that starts with policy_ask. Other tool calls are untouched, and nothing changes in advisory or host mode. The OpenClaw gate is active after gbrain setup openclaw rewrites the plugin. log_action now takes tool_use_id so an action the hook recorded is counted once.
