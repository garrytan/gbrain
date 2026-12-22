**gbrain starts the same way in every folder, whatever settings files the folder holds.**

### Fixed
- gbrain no longer loads the `bunfig.toml`, `tsconfig.json` or `jsconfig.json` of the folder it is started in. On Windows this isn't done yet for the command that `bun install -g` makes.
- gbrain reads the folder's `.env` itself and takes only `GBRAIN_SOURCE`, `GBRAIN_BRAIN_ID` and settings for output, time limits and sizes. A provider key such as `OPENAI_API_KEY` has to come from `~/.gbrain/.env` or your shell. Those always win, and an exported variable is no longer dropped because the file names it too. gbrain names what it ignores, and `gbrain doctor --only folder_env_names` lists it, also for the folders cron starts gbrain in.
- To load the `.env` of gbrain's own checkout in full while working on gbrain, run `bun --env-file=.env src/cli.ts`.

<!-- behavior-change: startup_settings_files -->
