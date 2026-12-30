**`gbrain doctor` checks a brain on the opt-in Rust engine.**

### Added
- With `"engine": "rust-next"`, `gbrain doctor` says whether the engine answers, whether every save reached its folder, which pages aren't read, how many passages lack an embedding, and what failed the last time in `gbrain sync`, Google or the chats. `gbrain doctor --alert` calls for a person only when the engine doesn't answer or a save can't get into its folder.

<!-- public-surface: no-behavior-change: only a brain on the opt-in rust-next engine is checked differently; doctor said there that no database was set up -->
