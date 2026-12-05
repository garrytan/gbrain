**The OpenClaw skill resolver plugin now keeps its warm worker across metadata-only state rewrites and pre-warms replacement workers asynchronously when the resolver library changes.**

### Fixed
- Fingerprinted only worker-affecting state (`library_sha256`) in the `gbrain-skill-resolver` OpenClaw plugin (code version 17) so metadata-only rewrites of `openclaw-skill-resolver.json` (such as `gbrain_version` bumps, refresh timestamps, or per-turn setting edits) never tear down or respawn the warm worker thread.
- Added proactive state-file watching and asynchronous replacement worker pre-warming with atomic swap and bounded drain retirement of replaced workers so library updates no longer trigger synchronous cold worker respawns inside the 100 ms turn deadline or leak old worker threads.
- Preserved the 200-skill large-catalog deadline floor at plugin code version 16 (`OPENCLAW_LARGE_CATALOG_PLUGIN_VERSION`) in `gbrain doctor` so gateways still running version 16 continue to report accurate deadlines after the bump to version 17.
