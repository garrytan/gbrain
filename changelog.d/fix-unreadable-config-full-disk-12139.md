---
important: data-loss
---
**A config file gbrain cannot read is never replaced, a full or read-only disk no longer gets a healthy local brain blocked, and switching the schema pack no longer switches the brain (#12139, #12138).**

### Fixed
- Every command that saves `config.json` now stops with an error that names the file when the file exists but cannot be read, is not valid JSON, or is a link to a missing file. `gbrain skillpack registry --url` used to replace such a file with its one setting, and `gbrain config set database_path` and `gbrain init` replaced a broken link. A missing or empty file is still written.
- `gbrain schema use`, `gbrain schema downgrade` and `gbrain skillpack registry --url` now write `config.json` in one step with owner-only permissions, like the other commands. A `config.json` that is a link is updated where it lives instead of being replaced by a local copy.
- When the disk under a PGLite brain is full, over quota or read-only, or this user cannot write the brain's files, commands now stop with `disk_unwritable`, name the cause and leave the brain as it was. The automatic repair used to treat this as damage, fail, and block the brain until a repair that can lose recent changes. A brain that really is damaged is still repaired as before.
- `gbrain schema use` and `gbrain schema downgrade` now change only `schema_pack` in `config.json`. They also saved the settings of the environment they ran in, from exported variables or `~/.gbrain/.env`. That included API keys, and a `GBRAIN_DATABASE_URL` took the place of a local brain's path, so later commands read and wrote the other database. The local brain's own files were not touched. If you ran either command with such a variable set, open `~/.gbrain/config.json`, check that `engine`, `database_url` and `database_path` name your brain, and remove copies of keys you did not put there. A `config.json` that these commands created could be read by other users of the computer. `chmod 600 ~/.gbrain/config.json` closes that.
- `gbrain schema use` before `gbrain init` no longer leaves a config whose pages are kept in memory only. A page saved then was reported as saved and lost when the command ended. It is now refused until there is a brain.
- `gbrain migrate` no longer undoes a setting that another command saves in `config.json` while the last part of the brain, the takes, is being copied.
- `gbrain setup <claude-code|codex|hermes> --skill-loading resolve` no longer undoes a setting that another command saves in `config.json` while the skills are being indexed.

### Added
- `gbrain pglite-repair --recheck` for a brain an earlier release already blocked this way. It opens a temporary copy, and if the copy opens, gbrain uses the brain again without a repair.

Contributed by @DaCal90, who reported the write-guard and disk-probe gaps and proposed fixes in #12152 and #12150.
<!-- behavior-change: full_disk_brain_recheck_12138 -->
