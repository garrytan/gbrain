**The repair command from `gbrain mcp expose --status` repeats the settings you published with.**

### Fixed

- When a check fails, `gbrain mcp expose --status` now prints a command with your own `--port`, `--funnel`, `--surface`, `--enable-dcr`, `--no-tailscale` and `--no-service`, with and without `--json`. Before, it always printed `gbrain mcp expose --yes`, which publishes with the defaults.
- If a saved setting is missing, can't be read or doesn't match what is installed, it prints no publish command and names the flags to pass yourself.
- `gbrain mcp expose --no-service` on a brain whose service is already installed keeps that service's `--surface` and `--enable-dcr` on record. Before, it recorded the defaults.
- `gbrain mcp expose --no-tailscale` on a brain that is already on your tailnet still refuses, but no longer suggests publishing again with the defaults.
- The server's own error log points to `gbrain mcp expose --status` for the command to run, instead of the bare `gbrain mcp expose`.

Reported in #13540. Contributed by @DaCal90.
