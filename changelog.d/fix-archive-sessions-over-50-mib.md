---
important: regression
---
**Claude Code and Codex sessions over 50 MiB are saved whole.**

### Fixed
- The conversation archive and `gbrain transcripts ingest` didn't save a Claude Code session whose file is over 50 MiB, and left out the middle of a Codex one that large. A file of any size is now saved whole. It is read in pieces, so a long session needs no more memory.
- After the upgrade, upkeep on each of your machines goes over its old long sessions once and adds what is missing, on the same pages. This works for sessions whose file still exists: Claude Code deletes its session files after 30 days by default. Set `cleanupPeriodDays` higher in its `settings.json` to keep them longer.
- `transcripts.archive.max_bytes` limits Claude Code and Codex sessions only when you set it below 50 MiB, so a value raised for a large Hermes store leaves none out.
- The same request sent twice in a row in Codex is saved twice. Before, the second one was taken for a copy of the first.
