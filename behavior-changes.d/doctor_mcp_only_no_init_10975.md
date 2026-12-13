---
kind: fix
---
gbrain doctor no longer offers gbrain init --pglite as a fix an agent may run without asking on a machine with no database URL configured whose Claude Code, Codex or opencode is registered to a remote gbrain over HTTP MCP (a config without database_url, or doctor --fast with no config). Running it created an empty local brain beside the remote one. The connection check now gives the same guidance as the no_brain error: the brain is reached over remote MCP, so do not run gbrain init. It carries no fix and is marked operator_judgement. When a harness MCP config cannot be read, it says to check for a remote registration first and how to create a local brain if there is none. Machines without a remote registration keep the init fix.
