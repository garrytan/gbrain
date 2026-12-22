**`gbrain files clean` no longer deletes your own files (#13468).**

### Fixed
- `gbrain files clean --yes` keeps ordinary files whose names end in `.redirect` or `.redirect.yaml`. It used to delete them by name alone.
- `gbrain files clean` removes a pointer only after it has checked that your storage holds exactly the file it points to. It names every pointer it keeps, with the reason, and exits 1. Without a storage backend it keeps them all. `--dry-run` shows the same list and exits 0.
