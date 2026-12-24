**`gbrain autopilot` now writes to its log what it is doing, and says so when it is stuck.**

### Fixed
- While autopilot works through your notes on a PGLite brain (or with `--inline`), `autopilot.log` gets a line about once a minute with the step, how many files are done and how long the run has taken. Before, those lines went only to `autopilot.err`, so a first import of many files looked like a program that did nothing.
- `gbrain dream` and autopilot also count the files of a sync on a brain with managed writes, which is what `gbrain init` sets up. Before, such a sync showed only its start and its end.
- When a step finishes nothing for five minutes, the log says that. When the whole process is frozen and can't write or react, a separate thread still writes that it no longer answers, what it was last doing and how to end it.
- `gbrain autopilot --status` no longer calls a long cycle stale while it is still finishing files.

Part of #14386
