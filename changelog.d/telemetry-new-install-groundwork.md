---
bump: patch
---

**`DO_NOT_TRACK=1` now turns gbrain's usage telemetry off, whatever you chose before.**

### Added
- `DO_NOT_TRACK` in the environment works like `GBRAIN_TELEMETRY=off`: nothing is recorded, asked or sent. `gbrain telemetry forget` and `pulse` still work when you run them.
- gbrain leaves one empty file, `~/.local/state/gbrain/installed-before`, that is never sent. It lets a later version tell a really new install from one whose `~/.gbrain` was deleted. Telemetry still stays off until you say yes.

<!-- behavior-change: do_not_track_telemetry -->
