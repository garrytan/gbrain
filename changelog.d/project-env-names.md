**gbrain now says so when it ignores a GitHub, Exa, Deepgram or X key in a project's `.env`.**

### Fixed
- `DEEPGRAM_API_KEY`, `EXA_API_KEY`, `GITHUB_TOKEN`, `GH_TOKEN` and `X_API_BEARER_TOKEN` in the `.env` of the folder gbrain is started in were ignored without a word. gbrain now names them at the start, and `gbrain doctor --only folder_env_names` lists them. To use one, put it in `~/.gbrain/.env` or export it.

### Changed
- The upgrade notice and `docs/guardrails.md` now say that a `GBRAIN_GUARDRAILS_MODULE` file can't import through a path alias from `tsconfig.json`. Use a relative path or an `imports` entry in its `package.json`.
