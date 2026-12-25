**Dated discussion lines in email digests are read as messages.**

### Fixed
- A page whose discussion is written as `[2026-05-15 10:30] Alice: ...`, with or without a leading `-`, `*` or `+`, now parses into messages with their speakers and times. Before, no built-in pattern read that form, so conversation facts skipped the page and `gbrain doctor` could count it as an unmatched transcript.
