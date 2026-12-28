---
kind: fix
---
On a local PGLite brain, a second agent session whose gbrain serve started while another session had the brain open now opens the brain by itself within a few seconds after that session closes. Its pushed memory and its full tool list come back without a tool call. While any agent session is open, a terminal command that needs the brain to itself is refused, now also after the session that opened the brain first has closed.
