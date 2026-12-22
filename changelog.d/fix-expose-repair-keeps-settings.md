**The repair command from `gbrain mcp expose --status` repeats the settings you published with.**

### Fixed

- When a check fails, `gbrain mcp expose --status` now prints a command with your own `--port`, `--funnel`, `--surface`, `--enable-dcr`, `--no-tailscale` and `--no-service`, with and without `--json`. Before, it always printed `gbrain mcp expose --yes`, which publishes with the defaults.
- If the saved settings are missing or can't be read, it prints no publish command and names the flags to pass yourself.
- The server's own error log points to `gbrain mcp expose --status` for the command to run, instead of the bare `gbrain mcp expose`.

Reported in #13540. Contributed by @DaCal90.
