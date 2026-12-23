<!-- behavior-change: local_session_reopens_brain -->
**On a local PGLite brain, a second agent session gets its pushed memory back by itself once the first session closes.**

### Fixed
- Two agent sessions on one PGLite brain (Claude Code and Codex, or two Claude Code windows): the second one's `gbrain serve` can't open the brain while the first has it. After the first closed, the second only looked again when its agent called a gbrain tool, so until then its messages got no pushed memory and nobody was told. The same happened to a session that started just as another closed. It now looks every 5 seconds, opens the brain once it is free, and the prompt hook and the full tool list work again. Nothing to configure.
- If several sessions wait, one gets the brain and the others keep waiting. A waiting `gbrain serve --http` goes first, because every session can share it.
- A brain that is missing, damaged or was replaced meanwhile, or a config that changed, still waits for a `gbrain_status` call: opening by itself never creates a brain and never resets a damaged write-ahead log. Postgres brains never wait this way.
- After a session closes, a waiting session now holds the brain within seconds, so a terminal command that needs the brain to itself works again only after every agent session is closed.
