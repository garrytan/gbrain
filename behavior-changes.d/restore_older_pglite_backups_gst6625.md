---
kind: fix
---
gbrain backup restore of a PGLite backup made by an older GBrain now upgrades the restored copy to the current database schema before it stops unfinished work and repeats later purges. Backups made before 0.60.417.0 failed to restore until now. The archive and the original brain are not changed. An older GBrain can no longer open the restored copy; use the GBrain you restored with, or a newer one.
