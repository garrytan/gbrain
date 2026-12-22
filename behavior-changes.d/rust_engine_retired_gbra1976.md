---
kind: action
---
The first Rust engine, an experiment that was off by default, is retired. Releases no longer carry its addon, `gbrain engine install rust` now refuses with `rust_engine_retired`, and upgrades no longer download the addon. PGLite and Postgres brains are not affected. If your config says `engine: rust`, the refusal names the last release that can open that brain; go back to a supported engine with `gbrain init --pglite` (or `gbrain init --url <postgres url>`) and load your notes with `gbrain import <notes folder>`. The old Rust brain directory is left as it is. If you turned on Rust shadow mode, turn it off with `gbrain engine shadow stop`; the brain it copied is unaffected.
