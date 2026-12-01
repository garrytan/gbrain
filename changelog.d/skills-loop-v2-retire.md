**Retire a skill you no longer use, and see which ones have gone quiet, with `gbrain skills retire` and `gbrain skills candidates`.**

### Added
- `gbrain skills retire <name>` keeps the live skill as a version and then removes its folder, so `gbrain skills undo <name>` brings it back byte for byte. It refuses a skill folder that is a symlink, one undo could not put back as it was (files a version leaves out such as dot files or a `skillopt/` optimizer history, an empty folder, or narrower permissions), and one whose kept copy no longer matches, and names what is in the way.
- `gbrain skills candidates` lists skills that per-message skill loading for the `--harness` you name has not put in front of the agent for 30 days, each with the retire command to run. `--dismiss <id>` stops offering one. It says `unavailable` or `partial` when skill loading is off for that harness, does not watch that folder, or has not watched long enough to tell, instead of an empty list.
- Per-message skill loading now records which skills it surfaced, by skill name and day only, plus the days it watched each harness, in `~/.gbrain/skill-surfaced.json`. Nothing you type is stored.

### Fixed
- A hand-edited undo history row that lost a file is no longer offered for undo. gbrain now checks each row's stored version id against its file list.
- An evolve draft made before execute bits joined the version id activates again for a skill with a script, instead of refusing as "already live".
- `gbrain skills diff` now shows the execute bits of a script the draft adds or removes, not only of one it changes.
