**`gbrain doctor` tells you when the conversation archive couldn't save a whole session.**

### Fixed
- The conversation archive doesn't save a Claude Code session whose file is over 50 MiB, and saves a Codex one that large without its middle. Until now the run reported no error and `gbrain doctor` said the archive was up to date. Both now say how many sessions are missing or incomplete, and so does `gbrain transcripts archive status`. The count is there after the first archive run on this version.
- Claude Code deletes its session files after 30 days by default. Set `cleanupPeriodDays` higher in its `settings.json` to keep the long ones until gbrain can read them. The fix that saves them is being built.
