---
important: data-loss
---
**A save to a page's file is no longer lost when it lands in the instant gbrain replaces or removes that file.**

### Fixed
- On a brain whose files gbrain manages, gbrain checked that a page's file hadn't changed and then renamed its own version over it. A save that another program made between those two steps was lost without a message. Now gbrain and the file trade places in one step, and gbrain compares the version that came out. If it isn't the one gbrain checked, the save goes back to its place and the write waits as a conflict, as it already did for a save made a little earlier. `gbrain repair stuck-recovery` shows both versions and lets you choose. The same goes for new pages, deletes, withdrawals, undone writes and shared skill files. (#13494)
- If gbrain is stopped right behind that step, the save goes back to its place on the next start. If you saved the file again before that, your newer version stays, and the one from before is kept beside it under a hidden name that gbrain writes to its log.
- Not covered: Windows and file systems that can't trade two files in one step, such as some network drives. There gbrain checks right before it replaces the file, as before. A program that keeps the old file open and writes to it after gbrain's check can still lose that write.
