**After a failed repair, the backup you restore opens again, and repairing it keeps a copy of its own log.**

### Fixed

- **A failed PGLite repair no longer blocks the folder that replaces the damaged one.** When the automatic repair failed, gbrain also refused the backup you put in its place and the new brain you created there. The record is now inside the damaged folder: that folder stays refused, also after you move or copy it, and the folder that replaces it opens. If the repair failed on an older version, delete `<brain>.repair-failed.json` when you put the backup in place. Reported by @DaCal90. (#13387)
- **Repairing a restored backup no longer deletes its write-ahead log without a copy.** After an approved `gbrain pglite-repair`, gbrain could take the damaged brain's repair backup for the backup of the folder you restored at the same path within a day. Repairing that folder then removed its log without saving it. Every folder now gets its own repair backup.
