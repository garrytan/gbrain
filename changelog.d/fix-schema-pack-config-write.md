---
important: data-loss
---
**Switching the schema pack no longer changes which brain gbrain uses.**

### Fixed
- `gbrain schema use` and `gbrain schema downgrade` now change only `schema_pack` in `config.json`. They used to save this session's environment settings too, from exported variables or `~/.gbrain/.env`. That included API keys, and a `GBRAIN_DATABASE_URL` replaced the path of a local brain, so later commands read and wrote the other database. If you ran either command with such a variable set, check `engine`, `database_url` and `database_path` in `~/.gbrain/config.json`, and remove keys you didn't put there. The local brain's own files were not touched.
- `gbrain schema use` before `gbrain init` no longer leaves a config that kept new pages in memory only. A page saved then was reported as saved and lost when the command ended. Such a page is now refused until there is a brain.
- `gbrain setup <claude-code|codex|hermes> --skill-loading resolve` no longer undoes a setting that another command saves in `config.json` while the skills are being indexed.
