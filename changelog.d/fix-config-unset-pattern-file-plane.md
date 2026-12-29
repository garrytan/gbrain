---
bump: patch
---
**`gbrain config unset --pattern` now removes every key the single-key `unset` would.**

### Fixed

- `gbrain config unset --pattern <prefix>` now removes every key the single-key `unset` would. It clears the `embedding_disabled` copy in `~/.gbrain/config.json`, so turning embedding back on with a pattern no longer reports success while embedding stays off. It also removes the keys that live only in that file: `self_upgrade.*`, the file-plane keys such as `backup.check_enabled` or `mcp.instructions`, and the consent preapprovals. On a mounted brain it still leaves the host's file alone. Contributed by @Barack-zero-to-one.

<!-- behavior-change: config_unset_pattern_file_plane -->
