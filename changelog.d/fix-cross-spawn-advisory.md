---
important: security
---
**The MCP server's process-spawning dependency moves to a patched release that closes a Windows command injection (GHSA-ghv9-86vm-4v8m, GST-4597).**

### Fixed
- `cross-spawn`, which the MCP SDK uses to start local servers, is pinned to 7.1 or newer.
- 7.0.x could run injected commands on Windows when it started a batch file with untrusted arguments.
- No settings or commands change; reinstall or upgrade to pick it up.
