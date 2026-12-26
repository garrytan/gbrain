---
kind: fix
---
When a GBrain update or a new schema pack makes sync read unchanged files again, gbrain sync now records the new commit first and reads those files afterwards, at most 15 minutes per sync; it can therefore end synced while files are left to read again. The count is in the sync result (pass.reread.left), in gbrain sync status --json (convergence.reread) and in the printed summary; later syncs read the rest. To read everything in one run, use gbrain sync --full.
