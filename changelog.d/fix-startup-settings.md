---
important: security
---
**Includes a security fix. Please update.**

### Changed
- From the `.env` of the folder it is started in, gbrain now takes only `GBRAIN_SOURCE`, `GBRAIN_BRAIN_ID` and settings for output, time limits and sizes. A provider key such as `OPENAI_API_KEY` has to come from `~/.gbrain/.env` or your shell, and those always win. If your key is only in a project's `.env`, move it, or search there runs without that provider. gbrain names each setting it ignores, and `gbrain doctor --only folder_env_names` lists them, also for the folders cron starts gbrain in.
- On Alpine Linux, a gbrain installed with Bun needs `apk add coreutils` once.
- To load the `.env` of gbrain's own checkout in full while working on gbrain, run `bun --env-file=.env src/cli.ts`.
- On Windows, another update follows. Please install that one too.

The known issues of [v0.60.883.0](https://github.com/garrytan/gbrain/releases/tag/v0.60.883.0) also apply to this version.

<!-- behavior-change: startup_settings_files -->
