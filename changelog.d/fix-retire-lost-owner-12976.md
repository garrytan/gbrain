**A PGLite brain moved to another machine can be written again: `gbrain sources writer deactivate --retire-lost-owner` retires the old owner, and `gbrain repair failed-writes` recovers the writes that were waiting for it.**

### Added
- `gbrain sources writer deactivate --retire-lost-owner` for a PGLite brain that still names the machine it was copied from as its owner. `--dry-run` changes nothing and shows the old owner, when it was last active and what waits for it; applying needs `--confirm-owner-stopped`, the owner's own confirmation that the old computer stopped writing (without it nothing changes and the command exits 3). The database then refuses the old machine's id (`owner_retired`), older gbrain builds included for claims and journaled writes. GBrain cannot stop a computer it cannot reach: an old machine that runs again changes its own separate copy, and those changes never reach this brain (#12976).
- `--copied-identity` for a machine cloned together with the old one's id. It gets a new id first, so only the shared one is retired.
- `gbrain repair failed-writes` resubmits the page saves, timeline entries and facts a retired machine left waiting, each under its original author. A save whose page has changed since is held as `page_changed`. Edits, tags, links, takes, deletes, `forget` and half-finished writes are listed as `review` with their full content and never resubmitted.

### Fixed
- `gbrain sources set-path` on a classic brain moves the fallback folder (`sync.repo_path`) along with the source it pointed at, and clears a retired owner's markers from the new folder.
- Registering a source path now sees an overlap with another source whose folder is absent below a symlinked parent, and uses the platform's own path separator.

Contributed by @KusumaBrata-dev. Contributed by @Masashi-Ono0611.
