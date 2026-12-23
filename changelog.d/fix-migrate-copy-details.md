---
important: data-loss
---
**A move with the older copier keeps how far you trust each page, and takes you change while it runs.**

### Fixed

- `gbrain migrate` now keeps the trust level of every page and the record of where it came from. Before, a page you had confirmed arrived with an unverified origin, so searches for trusted pages skipped it. Facts an agent wrote on a confirmed page stay marked as such. If you change a page's trust while the move runs, it stops before the switch, and the next run copies it. This is the move to PGLite, and the move to Postgres on Windows or with `migrate.graduation` turned off. If you moved a brain with an earlier version, your old database still has the levels.
- A take, grade or proposal that changed while takes were being copied, or right after, could arrive in its old version. Now the move waits for a change that is being saved, stops before the switch and says so. Run the command again to copy it as it is now.
- A new fact or take on the new brain never gets the number of one you had deleted for good on the old one, also after a second move. Before, records about the deleted one could end up attached to the new one.
