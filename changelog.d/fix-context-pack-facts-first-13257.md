**After a compaction, saved facts load even when the people and companies in the session are slow to read, and the agent is told what did not load.**

### Fixed
- The context pack read entity cards one after another and saved facts last, so with 50 ms to Postgres and four or more people the cards used up the time and the facts were dropped without a word. Facts are now read beside the cards on Postgres and before them on PGLite (#13257).
- When facts, cards or newer mentions fail, run out of time, or are cut to fit a token budget or the hook limit, the pack says so in one line and names the call that gets them (`recall` or `entity`). The Claude Code and Codex session-start hooks say the same when GBrain gave no pack.
- A failed read of the session's saved people and companies no longer replaces that list with an empty one.
