---
kind: fix
---
A Claude Code or Codex session that was resumed into a new file now has its own conversation page. Earlier releases wrote both files to one page, so each `gbrain transcripts ingest` run replaced one file's turns with the other's. If you import transcripts, run `gbrain transcripts ingest <file>` on a resumed session's files to rebuild its overwritten page, if you still have them. Don't run `ingest --all` for this: importing a Grok chat again after Grok compacted it, or a Codex chat over 50 MB, removes turns from its saved page. The conversation archive catches up on days it missed between maintenance passes on its own; the embedding of those days waits for your approval, as for any backfilled day.
