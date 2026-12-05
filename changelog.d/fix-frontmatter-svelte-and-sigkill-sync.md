**Importing Markdown files with unquoted template tags in YAML frontmatter (such as Svelte `{@render ...}` and `{#if ...}` titles) now succeeds without data loss, and retrying a local PGLite sync after an abrupt kill (`SIGKILL`) now recovers automatically from stranded locks.**

### Fixed
- Unquoted single-line template directives and closed bracketed titles in YAML frontmatter (such as `{@render ...}`, `{#if ...}`, `{% liquid %}`, and `[WIP] ...`) are now quoted automatically during import and sync instead of being rejected as unclosed flow collections, while genuinely unclosed brackets and protected visibility keys remain held.
- `gbrain import` now notes on stderr when unquoted YAML frontmatter values were recovered by quoting.
- Read-only PGLite lock inspection (`inspectLockHolder`, `peekLock`, and serve delegation probes) now verifies the OS kernel lock for `kernel-v1` datastores, so stale `.gbrain-lock/lock` metadata left behind by a killed `gbrain serve` no longer blocks `gbrain sources` or `gbrain sync` when a PID is reused.
- Persistent PGLite datastores now record pre-existing `gbrain_cycle_locks` rows when opening under the exclusive OS kernel lock and reclaim those abandoned rows automatically on `gbrain sync`, `gbrain sync --break-lock`, and dead-lock sweeps while keeping mutual exclusion intact for active writers.
