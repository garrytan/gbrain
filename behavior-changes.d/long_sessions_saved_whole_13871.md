---
kind: fix
---
The session-end hook of Claude Code and Codex saves the whole session, whatever the size of its file; before, it read only the newest 10 MiB. The compaction hook reads up to 200 MiB back instead of 2 MiB. A long session therefore saves more text, and fact extraction reads that text once. A saved session of more than 20,000 turns is no longer read again on every maintenance run.
