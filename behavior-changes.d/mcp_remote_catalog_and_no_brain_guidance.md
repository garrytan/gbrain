---
kind: fix
---
Remote HTTP MCP catalogs no longer advertise the six suspended code-read tools (code_callers, code_callees, code_def, code_refs, code_blast, and code_flow), and remote calls to them return unknown_tool while trusted local CLI calls keep working. On machines with no local brain configured but an enabled remote HTTP gbrain MCP registration in Claude Code, Codex, or opencode, no_brain errors now omit the automatic gbrain init fix and direct callers to use MCP tools instead so agents do not create an empty local shadow brain.
