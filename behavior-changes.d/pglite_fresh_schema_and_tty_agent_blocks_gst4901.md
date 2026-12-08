---
kind: fix
---
Fresh PGLite brains created by gbrain init and gbrain setup now load a canonical generated schema snapshot directly at the latest schema version instead of replaying over 340 historical migrations, while keeping identical tables, indexes, triggers, functions, sequences, and fresh per-brain identities (set GBRAIN_PGLITE_NO_FRESH_SNAPSHOT=1 to force legacy replay). Commands writing to an interactive human terminal now render plain readable output without [AGENT], [/AGENT], [SHOW USER], or [/SHOW USER] wrapper blocks while preserving every command, warning, risk, and exit code. Piped commands, agent harnesses (CLAUDECODE, CODEX_*, OPENCLAW_*, and gbrain child processes), and terminals setting GBRAIN_AGENT_OUTPUT=1 continue to receive full [AGENT] directive blocks unchanged.
