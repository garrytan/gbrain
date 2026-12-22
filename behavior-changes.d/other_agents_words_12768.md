---
kind: action
---
Messages from Claude Code agent-team teammates, and Codex threads opened by another program such as Claude Code's Codex plugin, are no longer saved as the brain owner's words. Conversation archive pages that got this wrong are corrected by the maintenance pass while their session files are still on disk; run gbrain transcripts archive backfill --from <date> to correct them now. Pages you made with gbrain transcripts ingest are corrected only when you import those session files again: run gbrain transcripts ingest <file>, or gbrain transcripts ingest --all if you imported everything. A page whose session file is gone stays as it was saved. Facts already filed on the owner from a corrected page leave the owner the next time facts are extracted from it.
