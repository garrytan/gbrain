**The first Rust engine's code is removed. PGLite and Postgres brains work as before, and a brain made on the old engine can be exported with one script.**
<!-- behavior-change: rust_engine_code_removed_gbra1976 -->

### Removed
- The engine itself (`rust/`, `src/core/rust-engine/`), its shadow mode (`src/shadow/`), and the tests, workflows and docs that existed only for them. The source stays under the tag `archive/legacy-rust-engine`.
- `gbrain engine swap`, `gbrain backup verify-store`, and every `gbrain engine shadow` command except `stop` now refuse with `rust_engine_retired`. The `--engine` option of `gbrain eval longmemeval` and `gbrain eval brainbench` is gone.

### Changed
- A config that says `engine: rust` refuses in every command, also when the environment names a database. The brain folder and the config's engine stay as they are, and the message says how to [export the brain](docs/guides/recover-old-rust-brain.md).
- `gbrain post-upgrade` on such a brain prints that message, runs no database migrations and succeeds, so an upgrade does not report itself unfinished.
- `gbrain engine shadow stop` removes what shadow mode left in a Postgres brain's database. With `--delete` it also removes the copy of the brain on this machine. `gbrain doctor` reports both under `shadow_leftovers`.
