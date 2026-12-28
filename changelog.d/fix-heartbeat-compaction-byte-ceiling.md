**Hook heartbeat writes no longer re-read the whole log on every write.**

### Fixed
- `writeHeartbeat` read the whole `heartbeat.jsonl` back on every write once it passed 400KB (2 x 5000 lines x 40 bytes), but only trimmed it past 10,000 lines. Real entries run 90 to 112 bytes, so a log already trimmed to 5000 lines sat at about 500KB and every hook heartbeat (three or four per Stop, one per prompt) re-read it and did nothing. The byte ceiling (1.5MiB) is now the only trigger, so the read happens exactly when the pass trims, and the trim keeps the newest 5000 lines within 768KiB through the same helper the session-receipts log uses. Measured on 2000 writes over a 5000-line log: 2000 full reads (about 1.1GB) and 20.8ms per write before, no reads and 2.8ms per write after.
- `correction-shadow.jsonl` had the same re-read past 400KB and now follows the same rule: past 1.5MiB it keeps its newest lines within 768KiB, and an explicit `maxLines` still trims past twice that many lines.
