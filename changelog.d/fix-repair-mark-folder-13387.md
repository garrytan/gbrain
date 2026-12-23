**After a failed repair, the backup you restore opens again.**

### Fixed

- **A failed PGLite repair no longer blocks the folder that replaces the damaged one.** When the automatic repair failed, gbrain also refused the backup you put in its place and the new brain you created there. It now remembers which folder the repair failed on and refuses only that one, also after a restart or after you move it away and back. If the note was left by an older version, move the damaged folder away and run any gbrain command once before you restore the backup. Reported by @DaCal90. (#13387)
