**Three tests no longer fail by chance on a slow or busy machine.**

### For contributors
- The alias search timing test runs on its own clock instead of a limit in milliseconds, the search statistics test keeps autovacuum away from its tables, and the report test keeps the replaced file so that its inode number can't come back.
