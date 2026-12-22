---
important: data-loss
---
<!-- behavior-change: datastore_targeting_12353 -->
**Stop `config set`, `init` and ordinary commands from pointing gbrain at another or an empty brain.**

### Fixed
- `gbrain config set database_url` and `database_path` now refuse when the command selected a mount or a brain that does not resolve, instead of rewriting the host brain's `config.json`. Use `--brain host` to change the host. Contributed by @DaCal90 (#12788).
- A plain `gbrain init` re-run keeps a configured Postgres brain and its URL, also when `config.json` names no engine, and `gbrain init --pglite` keeps a PGLite brain at its own path unless `--path` names another. Contributed by @DaCal90 (#12346).
- A PGLite brain that was opened before and is no longer at its path is refused with `brain_missing` by every command that opens it, not only `doctor` and `serve`, and no empty brain is built there. That holds when the drive goes while a command waits, opens or repairs the brain, or a server reconnects. An empty mount point left by an unmounted drive is covered once this version has opened the brain (`~/.gbrain/opened-datastores` remembers it). Contributed by @DaCal90 (#12353).
- A `config.json` with `engine` set to `pglite` and no `database_path` opens `~/.gbrain/brain.pglite` instead of an in-memory brain that lost every write, and `gbrain backup create` and `gbrain embeddings enable` find it there. Contributed by @DaCal90 (#12401).
