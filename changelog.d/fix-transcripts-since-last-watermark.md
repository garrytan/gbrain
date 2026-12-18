**`gbrain transcripts ingest --since last` no longer skips turns written while the previous run was reading.**

### Fixed
- The `--since last` watermark was the newest turn the last clean run saw. A turn written into a session file the run had already read, while it went on to later files, was older than the newest turn of one of those files, so the next run skipped that session until it got a newer turn: a session that ended during a run never had its last turns imported. A session stamped ahead of the clock moved the watermark past every session written until that time. The watermark now never passes the moment the run started.
