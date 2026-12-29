**On the opt-in Rust engine each agent gets a key of its own with `gbrain auth create`.**

### Added
- With `"engine": "rust-next"`, `gbrain auth create <name>` makes a key for `gbrain serve --http` and shows it once. `--member` says whose it is, `--source` where it saves, and `--scopes read` makes one that can't save. Without `--member` it reads and saves only what isn't private. `gbrain auth list` shows the keys, and `gbrain auth revoke <name>` takes one away for the next request on, without a new start.
- `gbrain serve --http` answers `/health` on that engine.

<!-- public-surface: no-behavior-change: only the opt-in rust-next engine answers these commands differently; it refused them before -->
