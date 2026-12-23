---
important: security
---
**`gbrain bootstrap harness` and `gbrain setup` now stop when the record of an earlier install is damaged or incomplete.**

### Fixed

- `gbrain bootstrap harness` and a normal `gbrain setup` install leave the install and its credentials unchanged when the install record (`bootstrap/harness.json`) exists but cannot be read. This covers broken JSON, missing fields, an empty file and a file gbrain has no permission to open. The message names the file and the way on, `gbrain bootstrap harness --source <id>`, which writes a new record and keeps the damaged file beside it. A missing record is still a first install. Severity is high, so upgrade to the next release.
- A `gbrain bootstrap harness` run that failed can be repeated with the same command. It asks for `--source <id>` when the record does not say which token an app uses.
- A repeated `gbrain bootstrap harness` keeps the Claude Code hooks on the source an earlier run named with `--source`.
- A repeated `gbrain bootstrap harness` prints the settings of each app's token in one line, and stops before it changes anything when the brain cannot read those settings. The message names the command that settles it.
- `gbrain bootstrap harness --remove` and `gbrain doctor` point to the same way on.

<!-- behavior-change: harness_record_unreadable_stops -->
