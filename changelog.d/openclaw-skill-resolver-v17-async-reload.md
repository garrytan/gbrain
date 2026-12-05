**The OpenClaw skill resolver plugin now pre-warms replacement workers asynchronously on library updates so active turns do not hit a cold respawn inside the 100 ms deadline.**

### Fixed
- Added proactive state-file watching, explicit worker-affecting fingerprinting (`library_sha256`), and asynchronous replacement worker pre-warming in the `gbrain-skill-resolver` OpenClaw plugin (code version 17). When the resolver library updates, active turns keep running on the existing warm worker with catalog rebuilds fenced off until the replacement warms up and swaps in atomically.
- Added commit-acknowledged retirement for replaced workers, per-catalog staging warm budgets, and isolated staging backoff with cold-swap fallback so replaced workers finish in-flight session commits before exiting and slow multi-catalog hosts never loop on staging timeouts.
- Preserved the 200-skill large-catalog deadline floor at plugin code version 16 (`OPENCLAW_LARGE_CATALOG_PLUGIN_VERSION`) in `gbrain doctor` and updated the version 16 outdated-plugin warning so gateways still running version 16 report accurate deadlines after the bump to version 17.
