---
kind: fix
---
A sync or connector run inside a long-lived process (gbrain serve, including MCP sync_brain, and autopilot) on a brain in classic mode now queues a durable facts-absorb job for each page, as a one-shot gbrain sync already did, instead of extracting in that process's memory. Closing the agent session no longer loses those facts or leaves the page held until gbrain jobs retry. On PGLite the resident serve extracts them about 5 seconds after the sync. On Postgres the job worker extracts them, so run gbrain jobs supervisor start if none is running. A model call that a normal shutdown interrupts is sent again once; a second interruption or a kill -9 during the call still holds the page.
