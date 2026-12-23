**`gbrain upgrade` no longer says it's done when the migrations or a clone's packages failed, and `--stop-mcp` stops an open server in time.**

### Fixed

- With Claude Code or another MCP client open on a local brain, `gbrain upgrade --stop-mcp` stopped gbrain's server only after the migrations, so they couldn't run. Now it stops the server first. The migrations run, and the one-time questions appear, including the one about automatic event extraction, which can cost money. (#13642)
- When the migrations fail, `gbrain upgrade` and `gbrain post-upgrade` now say so and exit non-zero. Before, the summary said "Migrations: complete" and the exit code was 0. (#13642)
- On a source clone, a failed `bun install` now fails the upgrade and names the command that finishes it. Before, it said "Upgrade complete" and the new code ran on the old packages. Running `gbrain upgrade` again now installs the packages and runs the migrations, also on the stable channel, where it used to say there was nothing to do. (#13327)

With `--stop-mcp`, the restart after the upgrade still stops a gbrain MCP server from this install when gbrain can't read which brain it serves. That's unchanged, and reconnecting starts it again.

The upgrade to this release still runs the old updater. If an MCP client is open during it, close the client first, or run `gbrain post-upgrade` afterwards.

<!-- behavior-change: upgrade_reports_failure_13642 -->
