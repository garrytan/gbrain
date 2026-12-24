---
important: data-loss
---
**Putting a backup of a local brain back while an agent session is open no longer damages it.**

<!-- behavior-change: brain_folder_replaced_while_open -->

### Fixed
- A GBrain process keeps parts of the brain it opened in memory. If you moved, deleted or copied over the brain folder while a session was open, that session wrote the old parts into the brain you had just put back, at the latest when it closed. Afterwards pages could be unreadable, and pages from the old brain could come back. Now every GBrain process that has a local brain open checks before each write that the folder and its files are still the ones it opened. If not, it writes nothing more, and the brain you put back stays as it is.
- The agent gets a clear error, `brain_folder_replaced`, for every call after that: nothing was saved, close this session and start a new one. Terminal commands and new sessions can use the brain you put back at once. `gbrain autopilot` ends, so that its service starts it again on the right brain.
- This does not repair a brain that was damaged this way before. Copy the backup back once more with all sessions closed.
- Do not save while the copy is still running: the copy can overwrite that save. Checks cost about 0.02 ms per save.
