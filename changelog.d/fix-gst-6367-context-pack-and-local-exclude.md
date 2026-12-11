**Return relevant pages in context packs on code and topic brains, quiet noisy setup notices, and keep local repo excludes out of tracked .gitignore.**

### Fixed
- Fall back to scoped title, keyword, and matching source lookups when `context_pack` receives repository or topic names without an exact entity page, preserving private-page, quarantine, trust-floor, and safe-chunk checks.
- Stop attaching stale-chunk and missing-takes onboarding notices to `context_pack` calls, and honor truthy `GBRAIN_NO_ONBOARD_NUDGE` values (`1`, `true`, `yes`, `on`) plus `GBRAIN_NON_INTERACTIVE=1` on stdio MCP sessions.
- Record `.gbrain-source` in Git's local `info/exclude` file during `gbrain sources attach` across repositories, subdirectories, and linked worktrees instead of modifying tracked `.gitignore`, while skipping paths already ignored by `.gitignore`.
