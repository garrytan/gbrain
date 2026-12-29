**The brain that `gbrain init` makes can now be moved to the opt-in Rust engine and back, with its files.**

### Added
- `gbrain engine move` takes a brain whose files are in the folder that gbrain made itself, and `gbrain engine back` brings those files up to date with the pages: new, moved, deleted and private ones too. A file you changed by hand in the meantime is kept in `~/.gbrain/moved-back` and named. A brain with a Git checkout of your own still can't be moved ([guide](docs/guides/move-to-rust-engine.md)).

### Changed
- `gbrain engine move` and `gbrain engine copy` no longer ask you to name the skills and the empty episode list that gbrain puts into every new brain with `--leave-out`.
