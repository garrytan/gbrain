---
type: feat
scope: mcp
---

- Add Level 1 relay ask/exchange FSM, epoch-fenced thread state, `/admin/handoff` lifecycle routes, and `verifyLevel1Participation` verification with cross-run isolation, grant-bound lease/reply guards, poison-pill handoff expiry, and post-handoff participation correlation. Both `/admin/grants` and `/admin/handoff` are opt-in when `options.relayStore` is configured and return `503 RELAY_UNAVAILABLE` in default `gbrain serve --http`.
