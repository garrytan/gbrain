**A failed step no longer repeats the database address or password in its result.**

### Fixed
- When a source's sync failed during `gbrain sources refresh`, the error went into the output as it came from the database. If that text held the connection address, its password would have been in the output and in `--json` too. It's now removed there, and in the results of other commands and doctor checks that passed such an error on unchanged (#8854). We haven't seen a real error that contained a password.

### Added
- `gbrain sources refresh --json` says in `refresh_status` how the refresh itself ended (`abandoned`, for example) when the sync that follows changes `status` to `sync_blocked` or `sync_deferred`.
