---
kind: add
---
Added `gbrain setup verify` (with `--json` and `--source <id>`) to verify standard `gbrain setup` and `gbrain init` installs from any directory including `$HOME`, checking engine health, embedding plane, repo-less or repo-backed write/sweep/graph/recall/magic-moment round-trip with probe cleanup, actual registered MCP surface, MCP stdio/HTTP wiring smoke, and the per-turn hook. On a thin client (a remote brain) it probes the remote `/health` and skips the local engine, embedding and round-trip checks. `gbrain bootstrap verify` now delegates setup-only installs without an explicit `--workspace` to `gbrain setup verify` instead of refusing `$HOME` or failing on missing bootstrap identity files.
