---
important: data-loss
---
**A brain on the default local database no longer loses confirmed saves when the power goes out.**

### Fixed

- **Saves reach the disk before gbrain says they're saved.** The local database (PGLite) never asked the system to write its files to the disk, so a power cut or system crash could lose the newest saves. In simulated cuts with `gbrain serve` running, 3 to 38 confirmed saves went missing each time. Every commit is now synced first, for single commands and `serve`; an import syncs its pages together before it reports them. Saving takes a little longer. On a Mac Studio, a single `gbrain put` takes about 0.1 seconds more, a `put` through a running server about 0.18 seconds instead of 0.05, and an import of 300 notes 1 to 3 seconds more. The first time you open an existing brain with this release, gbrain syncs all of its files once, about 2,300 in a small brain. On Windows that first opening can be slow. A real power cut on a Mac wasn't tested, and neither was Windows; the simulated cuts ran on Linux. Brains on Postgres don't change. (#13537)
- **A brain that was cut off opens again by itself in the common case.** A cut could leave an empty `postmaster.pid`, and the database then refused to start. gbrain now removes that empty file and says so. Notes still in your Markdown folder come back with `gbrain import <folder>`. Saves that were only in the database do not. (#13537)
- **A disk that fails to write is reported.** gbrain stops with `storage_error` and doesn't confirm the save. This includes a Mac drive that refuses to empty its own cache. (#13537)
