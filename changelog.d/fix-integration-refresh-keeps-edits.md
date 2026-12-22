---
important: data-loss
---
**`gbrain integrations install <recipe> --refresh` keeps your edits to copied files on every refresh, not just the first one.**

### Fixed
- The first refresh kept an edited file, and the next one replaced it with gbrain's copy and counted it as a routine update. An edit now stays until you pass `--auto take-theirs`, and every refresh lists it. Installs that an older release already refreshed are repaired on the next refresh, before anything is copied. (#13403)
- If the refresh journal of such an install was deleted, the files about to be updated are first copied to `.gbrain-source.backup/`, because an earlier edit can't be told from an old copy. (#13403)
- A file that a release adds to a recipe is now installed. If you already have your own file at that path, it is kept instead of overwritten. (#13403)

Contributed by @DaCal90
