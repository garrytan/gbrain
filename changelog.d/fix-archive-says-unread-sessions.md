**`gbrain doctor` tells you when the conversation archive couldn't save a whole session.**

### Fixed
- When the conversation archive couldn't read a session file, or could read only part of it, the run reported no error and `gbrain doctor` said the archive was up to date. Both now say how many sessions are missing or incomplete, and so does `gbrain transcripts archive status`. The count is there after the first archive run on this version.
