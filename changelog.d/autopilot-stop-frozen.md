**A frozen `gbrain autopilot` now ends itself after an hour instead of using a full core for days.**

### Fixed
- When autopilot's own process (a PGLite brain, or `--inline`) hasn't answered for an hour and the brain's files haven't changed in that time, autopilot ends the process. launchd or systemd starts it again, and it continues from the files already finished. What was saved before stays saved. A long step that is still writing, building an index or cleaning up a table is left alone.
- After three freezes in a row at the same step, autopilot stays off instead of starting forever. `gbrain doctor` and `gbrain autopilot --status` name the step and the command that starts it again, `gbrain autopilot resume`; after that, launchd, systemd or cron starts a fresh process. A newer gbrain version tries again by itself. While it is off, it doesn't block a PGLite brain for other commands.

Known limit: a single database statement that reads or computes for more than an hour without writing looks the same as a freeze from outside and is ended too. The next cycle repeats it.

<!-- behavior-change: autopilot_stops_frozen_process -->

Part of #14386
