**On the opt-in Rust engine, a source stops pushing when its remote's history was replaced, and tells you what to do.**

### Fixed
- With `"engine": "rust-next"`, a source whose remote no longer has commits that it had before sends and takes in nothing until you decide. Your saves go on in the folder. The answer to a save, `gbrain sources status` and `gbrain doctor` give the command for each way: take over the new history and keep what was saved since, or put the old one back.
- `gbrain engine move` and `gbrain engine back` take along what the brain knows about each remote, so this also holds right after a move.

To undo: revert this commit. There is no migration and no new setting.

Nothing changes for other brains.

<!-- public-surface: no-behavior-change: only the opt-in rust-next engine pushes differently -->
