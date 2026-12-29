---
important: data-loss
---
**A brain on Postgres works again after you lose the computer that had its folders.**

### Fixed
- Only the computer that has a source's folder writes its files. When that computer was lost, or the database was restored with `pg_restore` on a new one, every save was accepted and never finished, and no command ended that. `gbrain sources writer release --lost-owner <host-id>` now does: you say that the computer is gone, the saves that waited are finished, and every computer can save again. `--dry-run` shows first what it would do. It refuses while that computer runs gbrain. The refusals and `gbrain doctor` name the command, and [the guide](docs/guides/move-to-postgres.md#lost-computer) has all the steps, also for a stolen computer.
- `gbrain init --url` on a new computer opens such a brain. It used to stop with "The registered content root is missing; restore it".
- You can edit a page that you saved before its source had a Git folder. After the folder was connected, for example after a restore, every save to such a page was refused with "The canonical file was removed". It is now saved in the database, as before the folder came, and gets no file. A page whose file was deleted in Git is still refused.
- A running gbrain noticed that a source had been disconnected only after a refused save. It now reads the source again and saves.

Contributed by @DaCal90.
