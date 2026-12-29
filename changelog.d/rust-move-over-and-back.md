**You can now move a brain to the opt-in Rust engine with one command, and back with one command, with everything you saved in between.**

### Added
- `gbrain engine move --to <folder>` closes your Postgres or PGLite brain for saves, copies it, compares both row by row and goes on with the new one. If anything differs or fails, your brain is in use as before.
- `gbrain engine back` brings new, changed, moved, deleted and purged pages, private marks and facts into the old brain, compares, and uses it again. What the old brain can't take is held: it's named line by line and its text is kept in files, so you decide. It doesn't go back if a page is missing or something private would be open. `--only-if-same` stays on the Rust engine if anything would be held, and `--discard` returns without what was saved. What is private in one of the two brains is marked first, so nothing private is open if it stops halfway.
- While a brain is moved, an agent that still uses the old one gets one sentence that says why nothing was saved and what to do.
- A brain with a source whose files are in a Git checkout of your own can't be moved yet. The command says so and changes nothing. The Rust engine stays opt-in ([guide](docs/guides/move-to-rust-engine.md)).
- A fact you had forgotten before you copied or moved a brain stays forgotten in the new one, and after the way back. Contributed by @DaCal90.

### Changed
- A folder of the Rust engine that the release before made is opened and raised to the new format at once. An older gbrain refuses it afterwards.

### Fixed
- On the opt-in Rust engine, a page that was made private and opened again while its first text was still on its way to Git kept showing that first text, and later saves of it were set aside. Now the last save counts.
- On the opt-in Rust engine, saving an older text of a page no longer brings back a fact that was forgotten before the brain moved.
