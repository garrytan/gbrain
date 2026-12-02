**`gbrain setup openclaw` now resolves symlinked OpenClaw state and plugin directories to their real paths and removes duplicate `plugins.load.paths` entries instead of adding duplicate aliases on each run.**

### Fixed
- Canonicalized OpenClaw state, config, and managed plugin directory paths with nearest-ancestor `realpath` handling so symlinked `~/.openclaw`, `OPENCLAW_STATE_DIR`, and `OPENCLAW_PROFILE` mounts pass canonical paths to `openclaw plugins install --link` even before the plugin folder exists.
- Scoped `plugins.load.paths` cleanup and `plugins.installs` relinking to GBrain's managed plugins under a per-config lock, updating install records before pruning duplicate symlink aliases and verifying no matching load path remains before removing plugin files.
- Preserved symlinked plugin directory targets on uninstall by unlinking only the symlink leaf, and matched existing OpenClaw instruction and skill-loading ledger rows across symlinked and canonical paths using the latest recorded decision.
