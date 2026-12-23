**A PGLite brain you moved to another computer can be written again: `gbrain sources writer deactivate --retire-lost-owner` retires the old owner, and `gbrain repair failed-writes` recovers the writes that were waiting for it.**

**After a takeover, older gbrain versions can only read this brain, on any computer, and you can't go back to an older version.** An older one that tries to change something says `owner_retired: this brain moved to another machine, and this gbrain is too old to write to it. Update gbrain on this computer; until then it can only read`. It may also suggest `gbrain db-repair`; ignore that and update.

Shared Postgres brains aren't covered yet: there the command refuses and changes nothing. Update gbrain on the old computer, or shut that computer down, before you move the brain: until the takeover is done, an older gbrain that can open this brain's database folder can still change it.

### Added
- `gbrain sources writer deactivate --retire-lost-owner` for a PGLite brain that still names the machine it was copied from as its owner. `--dry-run` changes nothing and shows the old owner, when it was last active and what waits for it. Applying asks the brain's owner to type the old machine's id at a terminal; without a terminal nothing changes and the command exits 3. The old machine then can't open the moved brain, and the database refuses its saves (`owner_retired`), from an older gbrain too. GBrain can't stop a computer it can't reach: an old machine that runs again can still change its own files and its own separate copy of the brain (#12976).
- `--copied-identity` for a machine cloned together with the old one's id. It gets a new id first, so only the shared one is retired.
- What the old machine had set or half done carries over. Git commits and pushes it had turned off stay off, a waiting upload keeps its text (one over 24 MiB goes to a file, `upload_copy`), a private fact that waits for the database only is saved with this computer's next write, and a save it had already committed to Git is listed for review instead of being made again. A page file it was in the middle of replacing is kept as it was before (`before_copy`), and hidden files in which a crash may have left a page's text are named (`unfinished_copies`). A source removal it left halfway is dropped and named (`stopped_removals`), and the pages still left stay. If it was still removing private text from its files, the takeover waits and names the pages.
- `gbrain repair failed-writes` resubmits the page saves, timeline entries and facts a retired machine left waiting, each under its original author. A save whose page has changed since is held as `page_changed`. Edits, tags, links, takes, deletes, `forget` and half-finished writes are listed as `review` with their full content and never resubmitted. A write whose author has lost access (a revoked token, a disabled member, a page now private from them) is listed as `no_access` without its text.
- `gbrain doctor` names the old machine and the takeover before a move, the writes left to resubmit or review after it, and tells a retired machine that it is retired.

### Fixed
- A preview of `gbrain repair failed-writes` no longer keeps its own copy of the writes' text; the text stays in the request alone, where a purge removes it.
- `gbrain repair failed-writes` no longer resubmits a failed write whose token is bound to a disabled or removed member.
- `gbrain sources set-path` on a classic brain moves the fallback folder (`sync.repo_path`) along with the source it pointed at, and clears a retired owner's markers from the new folder.
- Registering a source path now sees an overlap with another source whose folder is absent below a symlinked parent, and compares Windows paths with their own separator and without regard to case.

Contributed by @KusumaBrata-dev. Contributed by @Masashi-Ono0611.
