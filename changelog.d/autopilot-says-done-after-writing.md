**On the opt-in Rust engine, `gbrain autopilot` notes a round before it says that it's done.**

### Fixed
- The line `chats: done` could appear a moment before `autopilot.json` had that round, so a script, or our own test, that read the file right then didn't find it.
