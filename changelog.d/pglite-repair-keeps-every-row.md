---
important: data-loss
---
**After a power cut, repairing a PGLite brain no longer loses saved rows, and a complete copy of the old folder is kept.**

### Fixed
- Rows saved before the crash could disappear at the first writes after a repair, and a later checkpoint could leave the brain unable to open. The repair now starts its new log and transaction numbers well past the lost ones.
- A page saved just before the crash could be missing by name, and saving it again stored a second one. The repair now rebuilds every index but the vector ones, and new rows never get an id that is already used.
- A row that was locked and then updated in a nested transaction could make its whole table unreadable after a repair.

### Changed
- A repair first copies the whole brain folder beside it. Without room for the copy it changes nothing and says so. To undo a repair, move that copy back.
- It then reads every row once and names any it can't read. It also says how many rows of each table were saved so shortly before the crash that nobody can tell whether the save was finished: those stay in the copy. If it's interrupted, the next command goes on from there. This takes a few minutes on a large brain.

Contributed by @DaCal90. Fixes #14037.
