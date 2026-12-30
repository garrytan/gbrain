---
kind: fix
---
A save of one page that a crash or kill cut off, and whose file was changed before gbrain could finish it, no longer waits for someone to run gbrain repair stuck-recovery. gbrain gives it back on its own: at once when the file is committed in Git as it is, otherwise two minutes after the file's last change. The file stays exactly as it is, the save ends as a source_changed conflict, and both versions and the save's own text are kept under backups/stuck-recovery in the gbrain folder. To put that text on the page after all, save it again.
