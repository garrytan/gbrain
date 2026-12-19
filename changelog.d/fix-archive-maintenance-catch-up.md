**The conversation archive no longer skips the days between two maintenance passes that are further apart than its window.**

### Fixed
- Once its first backfill was done, the maintenance pass archived only today and the previous `transcripts.archive.run_window_days` days (two by default). After a longer gap between passes, a machine closed from Friday evening to Monday morning for example, the messages written after the last Friday pass, and every day no pass ran on, were never archived, and `gbrain doctor` still reported the archive up to date. The pass now records the last day its window reached and, after a gap, first backfills from that day, in backfill's capped runs with the embedding held for approval.
