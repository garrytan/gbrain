**A note deleted or renamed upstream no longer keeps its old page after gbrain re-clones a lost `sources add --url` clone.**

### Fixed
- The re-clone kept only the newest commit, so the sync after it could not see what had changed upstream since the last sync: deleted notes stayed in the brain and a renamed note got a second page. It now fetches the history when the commit last synced is not the newest one. If that fails, it says so and works as before.
