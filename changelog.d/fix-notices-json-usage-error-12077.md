**Invalid `gbrain notices` arguments under `--json` now return a structured `invalid_params` JSON error envelope instead of plain usage text or empty stdout.**

### Fixed
- Return a structured `invalid_params` JSON error envelope with exit code 2 and a help suggestion when `gbrain notices` receives a missing subcommand, invalid or missing `week1` action, unknown subcommand, or invalid or missing `mute`/`unmute` notice code with `--json`, while keeping explicit `--help`/`-h`, human output, and valid JSON subcommands unchanged (#12077).
