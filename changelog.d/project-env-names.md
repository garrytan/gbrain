**gbrain now says so when it ignores a GitHub, Exa, Deepgram or X key, or a recipe's setting, in a project's `.env`.**

### Fixed
- Since v0.60.884.0, gbrain has ignored these in the `.env` of the folder it is started in without a word: `DEEPGRAM_API_KEY`, `EXA_API_KEY`, `GITHUB_TOKEN`, `GH_TOKEN`, `X_API_BEARER_TOKEN`, and what the integration recipes ask for, such as `TWILIO_AUTH_TOKEN`. It now names them at the start, and `gbrain doctor --only folder_env_names` lists them. To use one, put it in `~/.gbrain/.env` or export it.

### Changed
- The upgrade notice and `docs/guardrails.md` now say that a `GBRAIN_GUARDRAILS_MODULE` file can't import through a path alias from `tsconfig.json`. Use a relative path or an `imports` entry in its `package.json`.
