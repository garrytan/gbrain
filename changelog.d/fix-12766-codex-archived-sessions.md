**Archived Codex threads are now found by `transcripts status`, `transcripts ingest --all` and the conversation archive.**

### For users
- Codex moves a thread's rollout into `archived_sessions/` when it is archived; gbrain looked only in `sessions/`, so those threads were never read and nothing said they were missing.
- gbrain now reads both folders, and a thread that moves between them stays the same page and is never imported twice.

<!-- behavior-change: fix_12766_codex_archived_sessions -->
