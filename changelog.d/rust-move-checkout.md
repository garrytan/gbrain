**`gbrain engine move` now takes a brain whose notes are in your own Git repository, and `gbrain engine back` brings it home again.**

### Added
- The opt-in Rust engine goes on in the repository that a source already has: same folder, same branch, and it pushes only if the brain pushed before. Nothing is written there until the move is done.
- `--where-different page|file` says for all pages at once what counts where a page and its committed file say different things. Without it, the move names them and stops before it changes anything.
- `gbrain engine back` goes on from what is committed there, so the next `gbrain sync` has nothing to do. How it works: [move to the Rust engine](docs/guides/move-to-rust-engine.md#notes-in-a-git-folder-of-your-own).
