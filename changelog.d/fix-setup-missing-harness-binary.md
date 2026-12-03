**`gbrain setup claude-code` and `gbrain setup codex` now detect whether the target harness CLI binary is installed and report truthfully when it is missing instead of claiming memory works in that harness now.**

<!-- behavior-change: setup_missing_harness_binary_gst4899 -->

### Fixed
- Detected the `claude` and `codex` executables on `PATH` and in standard user install directories (`~/.local/bin`, `~/.claude/local`, and `~/.bun/bin`) during `gbrain setup claude-code` and `gbrain setup codex`, ignoring config-only directories created by setup itself.
- Reported the brain and config writes accurately when the harness binary is absent, printing a `Harness` status line, guiding `Next` to install the harness before opening a session, replacing the misleading wired-and-working copy in `first_run_decisions`, and emitting structured `harness_binary` status in `--json` output.
