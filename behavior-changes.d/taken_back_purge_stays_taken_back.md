---
kind: fix
---
A page purge you took back with gbrain pages unpurge stays taken back when you restore a backup from before the purge. Until now the restore deleted the page again. If you took a purge back with an earlier version and still keep an older backup, run gbrain pages unpurge <slug> once more, so the purge record knows it.
