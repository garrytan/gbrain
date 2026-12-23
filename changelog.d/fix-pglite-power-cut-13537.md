---
important: data-loss
---
**A brain on the default local database no longer loses confirmed saves when the power goes out.**

### Fixed

- **Saves reach the disk before gbrain says they're saved.** The local database (PGLite) never asked the system to write its files to the disk, so a power cut or system crash could lose the newest saves. In simulated cuts with `gbrain serve` running, 3 to 38 confirmed saves went missing each time. Every commit is now synced first, for single commands and `serve`; an import syncs its pages together before it reports them. MAC_COST Brains on Postgres don't change. (#13537)
- **A brain that was cut off opens again by itself in the common case.** A cut could leave an empty `postmaster.pid`, and the database then refused to start. gbrain now removes that empty file and says so. Notes still in your Markdown folder come back with `gbrain import <folder>`. Saves that were only in the database do not. (#13537)
- **A disk that fails to write is reported.** gbrain stops with `storage_error` and doesn't confirm the save. (#13537)
