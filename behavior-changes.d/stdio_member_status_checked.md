---
kind: action
---
A stdio server that names a member (gbrain serve --stdio-member, or config mcp.stdio_member) now answers only while that member is enabled. If the member is disabled, removed or unknown, every MCP call except whoami is refused with access_member_disabled, and the message says which it is. The brain owner fixes it by enabling the member (gbrain access member enable <id>) or by naming the right one (gbrain setup claude-code|codex --stdio-member <id>, or gbrain config set mcp.stdio_member <id>); gbrain access member list --all shows every id with its status. A server that names no member is unchanged.
