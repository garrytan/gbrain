---
important: security
---
**Mount resolution, init, config, and PGLite path handling now fail closed on malformed mounts, invalid GBRAIN_HOME, unsafe mount targets, non-empty PGLite directories, and URL or unexpanded tilde paths without echoing credentials.**

### Fixed
- Propagate `loadMounts()` errors in `resolveBrainId()` so a malformed `mounts.json` fails closed instead of silently writing mount-folder data into the host brain, while preserving explicit `--brain host` override (#12588).
- Reject URL schemes and unexpanded leading `~` in PGLite `database_path` across `PGLiteEngine.connect`, `init --path`, `config set database_path`, and `mounts add --db-path` before any directory creation and without echoing credentials, emitting structured JSON errors under `init --json` and suggesting `homedir()` expansion only for `~`, `~/`, or `~\` (#12625).
- Refuse non-empty non-brain directories after normalizing PGLite paths in `init --pglite --path` and `mounts add --db-path` while continuing to accept empty, OS-litter-only, and existing `PG_VERSION` brain directories (#12589).
- Diagnose `GBRAIN_HOME` pointing at an existing `.gbrain` folder or using relative or `..` segments as `config_error` (`gbrain_home`) before init or engine connect, and fail closed in `loadConfig()` on non-`ENOENT` read errors or malformed or non-object `config.json` while reporting `config_unreadable` in `serve-status` (#12590).
- Warn on stderr without echoing URLs when `GBRAIN_DATABASE_URL` or an effective `DATABASE_URL` overrides newly saved `config.json` in `init` or `config set`, honoring the cwd `.env` #427 guard (#12594).
- Normalize relative PGLite paths to absolute paths before saving in `init`, `config set database_path`, and `mounts add --db-path`, expand leading `~/` on `mounts add --path`, and reject empty or whitespace paths (#12597).
- Guard `mounts add --path` via real-path directory checks against non-directories, filesystem root, `homedir()` and its ancestors, and `configDir()` or `GBRAIN_HOME` and its ancestors (#12598).

<!-- public-surface: no-behavior-change: dispatch-phase.json reflects internal loadConfig() to tryLoadConfig() and resolveServeStartupBrain() refactoring for fail-closed corrupt-config handling; documented CLI commands, flags, and exit codes are unchanged -->
