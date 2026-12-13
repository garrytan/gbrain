---
kind: fix
---
When a checkout refresh blocks the initial publication of a concept before the writer accepts it, maintenance now warns instead of counting a failure. Nothing was queued for that concept. The next scheduled run may repeat synthesis, including a paid model call. If the page was already saved privately and the refresh blocks making it public, the failure still appears.
