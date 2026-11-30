---
kind: fix
---
gbrain setup claude-code and gbrain setup codex now adopt a plain MCP entry another tool registered for this same install (claude mcp add gbrain -- <gbrain> serve, or the codex equivalent: this install's gbrain binary, serve and nothing else, no env but this install's GBRAIN_HOME) instead of refusing it with setup_owner_conflict. Setup rewrites it to start through its launcher with the tool surface it already served (mcp_surface, else full, unless --surface is given), records it as adopted so --remove keeps a working entry, and leaves every other server alone. An entry for another binary, with other arguments, other env or another GBRAIN_HOME is still refused.
