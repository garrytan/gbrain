**A stdio server that names a member now works only while that member is enabled, and its refusal says what is wrong and how to fix it.**

<!-- behavior-change: stdio_member_status_checked -->

### Fixed
- `gbrain serve --stdio-member <id>` and config `mcp.stdio_member` are checked on every MCP call, the way `gbrain serve --http` checks a token bound to a member. While the named member is disabled, removed or unknown, or the config value is not a member id, each call except `whoami` is refused with `access_member_disabled`. The message names the member, says which of those it is, and gives the command that fixes it, so a mistyped id is clear at once.
- A write such a server queued is checked again before it is published, and again before facts are extracted from it.
- `whoami` still answers and explains the binding.
- A stdio server that names no member works as before.
