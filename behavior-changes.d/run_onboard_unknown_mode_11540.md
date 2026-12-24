---
kind: fix
---
The MCP tool run_onboard now refuses a mode other than check, auto or auto-with-prompt with invalid_params before it does anything. It used to treat any other word as an automatic run, so with max_usd set it started repairs. Leaving mode out still means check.
