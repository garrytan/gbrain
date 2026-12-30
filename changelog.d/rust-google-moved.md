**A brain with Gmail, contacts and calendar can move to the opt-in Rust engine, and back.**

### Added
- `gbrain engine move` takes Google sources along. Afterwards `gbrain sources add <name> --kind google` goes on where the old brain stopped, on the same pages, with the notes and private marks you put there. What you purged stays out.

### Fixed
- `gbrain engine back` no longer names a page as different, and leaves its text in `~/.gbrain/moved-back`, only because a field with several parts has them in another order.

<!-- public-surface: no-behavior-change: only a brain on the opt-in rust-next engine, or one that moves to it, is handled differently; a Google source was refused before -->
