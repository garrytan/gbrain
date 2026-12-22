---
kind: fix
---
A Claude Code or Codex session that was resumed into a new file now has its own conversation page. Earlier releases wrote both files to one page, so each `gbrain transcripts ingest` run replaced one file's turns with the other's. If you import transcripts, run `gbrain transcripts ingest --all` once without `--since`: it rebuilds the overwritten pages from the session files you still have and adds the missing ones. The conversation archive catches up on days it missed between maintenance passes on its own; the embedding of those days waits for your approval, as for any backfilled day.
