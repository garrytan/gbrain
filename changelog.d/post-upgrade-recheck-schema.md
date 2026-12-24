**`gbrain post-upgrade` finishes on older PGLite brains again.**

### Fixed
- `gbrain post-upgrade` and `gbrain apply-migrations` finish on a PGLite brain that was last opened by a version before 0.60.160. They stopped with `column h.git_durability does not exist`, and the printed fix failed the same way, until another command such as `gbrain search` had updated the database.

Fixes #13933

Contributed by @DaCal90
