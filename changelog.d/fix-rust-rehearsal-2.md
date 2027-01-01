**On the opt-in Rust engine, notes that an earlier version couldn't read are read after the upgrade, and `gbrain forget <id> --source <id>` works.**

### Fixed
- **Notes whose first lines couldn't be read get another try** when the engine starts. Before, `title: @home tasks` stayed "not read" after an upgrade that can read it, until somebody changed the file. Reported by @DaCal90.
- **`gbrain forget <id> --source <id>`**, as the guides write it, is no longer refused as an unknown option.
- **A PGLite brain that is being moved answers `brain_moved`** through a running `gbrain serve` too, instead of `internal_error` and the advice to restart it. Reported by @DaCal90.
- **`gbrain engine back` ends when a page of an earlier, stopped try was renamed meanwhile and its old name belonged to a page deleted before the move.** Before, every further try stopped with "it is deleted there" and the brain stayed on the Rust engine. Reported by @DaCal90.
- **`gbrain engine back` commits what had to wait because Git was busy.** With the notes in your own repository, the last changes and deletions stayed out of it when somebody held its index as the command started. It tries once more at the end, and names the files that still aren't committed. Reported by @DaCal90.
- **`gbrain engine move` no longer asks for a commit or a sync of what gbrain itself is about to commit**, when several agents save in a repository where it commits, nor for a sync that ran while it looked at another repository, or of a changed `README.md` or `AGENTS.md` beside the notes, which are no pages. Reported by @DaCal90.
