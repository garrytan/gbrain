**A brain whose owner machine is gone can be written again: `gbrain sources writer deactivate --retire-lost-owner` retires the old owner, and `gbrain repair failed-writes` recovers the writes that were waiting for it.**

### Added
- `gbrain sources writer deactivate --retire-lost-owner` for a PGLite brain that still names the machine it was copied from as its owner, and for a shared Postgres brain that lost one of its machines. `--dry-run` changes nothing and shows the old owner, when it was last active and what waits for it. Applying asks the brain's owner to type the old machine's id at a terminal; without a terminal nothing changes and the command exits 3. The database then refuses the old machine's writes (`owner_retired`), older gbrain builds included, until the current owner transfers a source to it. GBrain cannot stop a computer it cannot reach: an old machine that runs again can still change its own files, or its own separate copy of a PGLite brain (#12976).
- On Postgres the brain stays managed and other machines keep their checkouts. `--owner-host` names the lost machine when there are several, an owner that is still running is refused, and `gbrain sources writer claim` then takes each source over in this machine's own folder.
- `--copied-identity` for a machine cloned together with the old one's id. It gets a new id first, so only the shared one is retired.
- What the old machine had set or half done carries over. Git commits and pushes it had turned off stay off, a waiting upload keeps its text, and a save it had already committed to Git is listed for review instead of being made again.
- `gbrain repair failed-writes` resubmits the page saves, timeline entries and facts a retired machine left waiting, each under its original author. A save whose page has changed since is held as `page_changed`. Edits, tags, links, takes, deletes, `forget` and half-finished writes are listed as `review` with their full content and never resubmitted. A write whose author has lost access (a revoked token, a disabled member, a page now private from them) is listed as `no_access` without its text.

- `gbrain doctor` names the lost machine and the takeover before a move, the writes left to resubmit or review after it, and tells a retired machine that it is retired.

### Fixed
- `gbrain repair failed-writes` no longer resubmits a failed write whose token is bound to a disabled or removed member.
- `gbrain sources set-path` on a classic brain moves the fallback folder (`sync.repo_path`) along with the source it pointed at, and clears a retired owner's markers from the new folder.
- Registering a source path now sees an overlap with another source whose folder is absent below a symlinked parent, and compares Windows paths with their own separator and without regard to case.

Contributed by @KusumaBrata-dev. Contributed by @Masashi-Ono0611.
