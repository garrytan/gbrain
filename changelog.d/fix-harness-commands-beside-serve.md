**More commands work while `gbrain serve` is running on a local brain (#12386).**

### Fixed
- `gbrain sources status` (with `--holds` too), `gbrain sources list`, `gbrain repair file-drift`, `gbrain recall`, `gbrain config get`, `gbrain config set` of a `memory.*` setting and `gbrain transcripts archive` used to refuse with `pglite_busy` until you closed your agent session. They now run inside the server that holds the brain and print the same output and exit code as without one. `repair file-drift --apply` still asks before it changes a file.
- `gbrain sync --source <id>` of a Git source no longer fails with `writer_coordinator_required` while a server is running. It imports the checkout as it is and says so, as it does without a server.

<!-- behavior-change: commands_beside_serve_12386 -->
