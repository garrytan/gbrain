---
kind: fix
---
Agent Relay no longer cancels a turn ten minutes after it started. With the ACP, Claude and Codex drivers a turn is now cancelled only after 30 minutes in which the agent writes nothing at all, so long tasks run to their end. An agent that keeps writing is never stopped by this limit; stop it with gbrain relay session stop and --mode interrupt_turn.
