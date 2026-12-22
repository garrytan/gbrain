---
kind: action
---
Messages from Claude Code agent-team teammates, and Codex threads opened by another program such as Claude Code's Codex plugin, are no longer saved as the brain owner's words; a teammate's message is saved under the speaker Another agent. Pages saved before this release are not changed on their own. A page you made with gbrain transcripts ingest is corrected when you import its session file again: run gbrain transcripts ingest <file>, or gbrain transcripts ingest --all if you imported everything; facts filed on the owner from it leave the owner the next time facts are extracted from the page. A conversation archive day saved earlier keeps its old speakers until gbrain writes that day again for another reason, such as a new message in the session.
