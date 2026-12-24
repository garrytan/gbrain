---
kind: fix
---
Agent Relay no longer cancels a turn ten minutes after it started. With the ACP, Claude and Codex drivers a turn is now cancelled only after 30 minutes without a line of output from the agent (stderr doesn't count), so long tasks run to their end. An agent that keeps writing is never stopped by this limit; stop it with gbrain relay session stop.
