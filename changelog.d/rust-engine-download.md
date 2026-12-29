**A brain on the opt-in Rust engine no longer needs a program that you build yourself: GBrain fetches it and checks it.**

### Added

- `gbrain engine install rust-next`, or the first command that needs it, fetches the one of your release, and starts it only after checking that our release workflow built it. After an upgrade the new one takes over by itself. A program that you named in `rust_next_bin` or `GBRAIN_RUST_NEXT_BIN` is used as before, and nobody else downloads anything. The programs come with a later release; until then the command says so.
- `gbrain doctor` says which engine the brain uses. On the Rust engine it now asks that engine, in place of reporting a broken database. `gbrain engine status` also shows its program.

### Fixed

- On a brain on the Rust engine, `gbrain init` no longer replaces the config with that of a new brain, and `gbrain post-upgrade` no longer fails.
