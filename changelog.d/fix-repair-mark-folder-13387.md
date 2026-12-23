**After a failed repair, the backup you restore opens again, and every repair keeps a copy of the log it removes.**

### Fixed

- **A failed PGLite repair no longer blocks the folder that replaces the damaged one.** When the automatic repair failed, gbrain also refused the backup you put in its place and the new brain you created there. The record is now inside the damaged folder: that folder stays refused, also after you move or copy it, and the folder that replaces it opens. If the repair failed on an older version, delete `<brain>.repair-failed.json` when you put the backup in place. Reported by @DaCal90. (#13387)
- **`gbrain pglite-repair` no longer deletes a write-ahead log without a copy.** Within a day of an earlier repair, gbrain could take that repair's backup for the current one. A backup you had restored at the same path then lost its own log. Every repair now takes its own backup, and cleaning up old ones keeps those of a folder that hasn't opened since its repair.
