**Fix twenty-three doctor, minion, serve, CLI, sync, skillpack, and guide issues across low-risk subsystems.**

### Fixed
- Doctor checks now compare symlinked autopilot lock paths by device and inode, mark capped or unreadable cron scans and oversized-only conversation coverage as unknown health, report zero days to exhaustion on idle scopes that reached their lifetime ID limit, and record missing writer roots as skipped instead of reporting healthy.
- Minion scheduling and job inspection now route database-backed sources without a local path into connector auto-drains, preserve newer global-maintenance verdicts across out-of-order async checks, wake capacity-limited workers immediately when a slot frees, defer explicit syncs behind active autopilot freshness runs, apply status filters in SQL for finished-since job listings, and grant extract-ner a thirty-minute default wall-clock timeout.
- Stdio MCP serving now defers idle-timeout shutdown while RPC requests remain in flight and re-arms the full idle window after requests finish.
- CLI and core helpers now reject capabilities probes exceeding fifty op names with invalid_params, guard config unset notes with Object.hasOwn, name configured-but-unloaded schema packs in extract explain, refuse missing configured packs in schema show with a schema list hint, match JavaScript Unicode whitespace trimming in Apple Contacts identity-review guards, and carry the total file count on interrupted initial git and plain-directory syncs.
- Skillpack tooling now counts all catalog pages in personal skill follow checks, prints a shell-quoted scaffold rerun hint for third-party packs, and normalizes GNU tar permissions so identical checkouts pack to the same SHA-256 across umasks.

### Documentation
- Updated doctor --only help text to document that fence_integrity persists its scan cursor.
- Clarified in the page anatomy guide that aliases do not resolve wikilinks and bare filename wikilinks require link_resolution.global_basename.
