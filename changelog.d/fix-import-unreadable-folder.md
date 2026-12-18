**`gbrain import` reports a folder it cannot read as a failure instead of finishing as a clean run.**

### Fixed
- A folder `gbrain import` could not read (no permission to list or enter it, or, in a git checkout, a tracked file behind such a folder) was skipped without an error: the import exited 0 with `status: "success"`, and a git import moved `sync.last_commit` past files it never read, so the next sync did not look at them again. Each such path is now a failure of the run, with its path and error code in `failures`: the import ends `partial` with exit 1 and `sync.last_commit` stays put. The plain-directory source sync and the `import` job go through the same import and report it too; full sync is unchanged.
