**`gbrain files clean` no longer deletes your own files (#13468).**

### Fixed
- `gbrain files clean --yes` keeps ordinary files whose names end in `.redirect` or `.redirect.yaml`, pointers you added a note to, and everything inside your local storage folder or behind a link in it. It used to delete them by name alone.
- If another program puts a file at a pointer's name while `gbrain files clean` is about to delete the pointer, that file is kept. If it can't go back to its name, the command prints where it is.
- `gbrain files clean` removes a pointer only after it has checked that your storage holds exactly the file it points to. It names every pointer it keeps, with the reason, and exits 1. Without a storage backend it keeps them all. `--dry-run` shows the same list, exits 0 and changes nothing, not even the storage folder's permissions. Both read each stored file in full to check it, so with S3 or Supabase that's one download per pointer.
