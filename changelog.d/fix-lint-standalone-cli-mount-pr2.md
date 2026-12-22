---
important: data-loss
---
<!-- behavior-change: lint_standalone_cli_mount_scope_13005 -->
**Wire standalone CLI `gbrain lint` to DB-backed classic/managed sync scope and mount routing, and stop mounted managed PGLite maintenance from poisoning the host datastore.**

### Fixed
- Fixed `PersistenceConsumer` (`src/core/persistence/consumer.ts`) and `prepared-maintenance.ts` to resolve the PGLite datastore path via `managedFilesystemDatastorePath(engine)` and propagate the selected brain config into maintenance waits so mounted managed PGLite writes never stamp or register the classic host datastore.
- Wired standalone CLI `gbrain lint` (`src/commands/lint.ts`) to connect to the resolved local or mounted brain (`--brain`, target-first `.gbrain-mount` resolution before `process.cwd()`, thin-client refusal of explicit `--brain` while tolerating ambient mount hints on read-only runs, and segment-by-segment symlink boundary verification across brains and sources), enforcing classic/managed sync scope and coordinator publication while failing closed on `--fix` when the configured brain is missing, locked, or unreachable and warning report-only on read-only or `--dry-run` runs.
- Updated `gitIgnoresDir` (`src/commands/import-reserved-paths.ts`) to distinguish bare self-ignoring subdirectories (`.gitignore` containing `*` without `!` allowlist rules) from allowlist subdirectories and repository roots, updated `collapseBlankLinesOutsideFences` (`src/commands/lint-fences.ts`) to preserve blank lines inside list- and blockquote-indented fenced code blocks, switched source config parsing in `src/commands/lint.ts` to shared `parseSourceConfig`, and refined `resolveManagedPathInsideRoot` to tolerate concurrent parent-directory `ENOENT` and case-insensitive APFS/NTFS path spellings while rejecting `symlink/..` escapes.
