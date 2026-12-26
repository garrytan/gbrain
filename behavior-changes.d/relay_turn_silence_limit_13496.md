---
kind: fix
---
Agent Relay no longer cancels a turn ten minutes after it started. With the ACP, Claude and Codex drivers a turn is now cancelled only after 30 minutes without a line of output from the agent (stderr doesn't count), so long tasks run to their end. An agent that keeps writing is never stopped by this limit; stop it with gbrain relay session stop. A session whose last turn was cancelled, interrupted or cut off now ends as failed with error_code turn_unfinished and an exit code other than 0; before, it could read completed with exit code 0. Interrupting a Claude Code turn keeps the session open for the next message instead of ending it.
