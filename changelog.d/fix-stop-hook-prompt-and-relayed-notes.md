---
important: regression
---
**Another agent's report that arrives while Claude Code works is no longer saved as your own words.**

### Fixed
- When another agent's message waited in Claude Code's queue, its text could be saved as something you said. That happened when the session file didn't name the sender and Claude Code had written its own note under the message, such as "not typed by your user". Such a message is now left out, also when it holds several reports. What you type around or after one still counts as yours. (#12395)
- With `memory.auto_writeback` turned on, the request that started a turn is saved again. Since the last change, an answer to a question, the reason for a refusal or a message you sent while Claude Code was working took its place. (#12395)

Contributed by @DaCal90
