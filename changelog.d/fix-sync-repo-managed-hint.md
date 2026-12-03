**Fix `gbrain sync --repo <path>` on managed brains so unregistered paths fail with an actionable first-try fix instead of ignoring the path and looping on `gbrain sync --source default`.**

<!-- behavior-change: sync_repo_managed_fix_gst4897 -->

### Fixed
- Managed-brain `gbrain sync --repo <path>` now validates the requested path before running managed sync, refusing unregistered directories with `sync_not_applicable` (reason `unregistered_repo`) and a first-try fix (`gbrain sources add` for committed Git repos, or `gbrain import` for plain folders on a default content brain) while redirecting paths that belong to another registered source.
- `resolveManagedSyncContext` now checks for gbrain-owned content directories before `managedGitTopLevel`, eliminating circular `gbrain sync --source default` fix hints when `default` is a managed content directory.
- Updated `gbrain --help`, `gbrain sync --help`, `gbrain features`, and sync docs to show `gbrain sources add <id> --path <path>` and `gbrain sync --source <id>` for managed brains.
