**Your agent can now go through conversations nobody picked the facts out of, and save what matters.**

### Added
- `unread_conversations` (CLI `gbrain unread-conversations`) lists saved conversations and meetings whose facts nobody has saved yet, newest first, and how many are left. The agent reads each one, saves its facts, and takes it off the list. A conversation that grows comes back. Every MCP connection that lists the memory tools gets it, and the saving instruction says when to use it. Try: *"Go through my unread conversations and save what matters."*

GBrain only keeps the list. It reads no text for facts here and calls no model. The marks live in the database, so after a rebuild from files the conversations are on the list again and a fact can be saved twice.
