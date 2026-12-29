**You can now move a brain to the opt-in Rust engine with one command, and back with one command, with everything you saved in between.**

### Added
- `gbrain engine move --to <folder>` closes your Postgres or PGLite brain for saves, copies it, compares both row by row and goes on with the new one. If anything differs or fails, your brain is in use as before.
- `gbrain engine back` brings new, changed, moved, deleted and purged pages, private marks and facts into the old brain, compares, and uses it again. It names what differs and doesn't go back if something is missing or would be open that was private. `--keep-beside` accepts pages that say something else and keeps their text in files, and `--discard` returns without what was saved. What is private in one of the two brains is marked first, so nothing private is open if it stops halfway.
- While a brain is moved, an agent that still uses the old one gets one sentence that says why nothing was saved and what to do.
- A brain with a source that has a folder of its own, such as a Git checkout, can't be moved yet. The command says so and changes nothing. The Rust engine stays opt-in ([guide](docs/guides/move-to-rust-engine.md)).

### Changed
- A folder of the Rust engine that the release before made is opened and raised to the new format at once. An older gbrain refuses it afterwards.
