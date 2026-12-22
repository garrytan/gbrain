**gbrain starts the same way in every folder, whatever settings files the folder holds.**

### Fixed
- gbrain no longer loads the `bunfig.toml`, `tsconfig.json` or `jsconfig.json` of the folder it is started in. On Windows this isn't done yet for the command that `bun install -g` makes.
- gbrain reads the folder's `.env` itself and takes only the names it accepts, `GBRAIN_SOURCE`, `GBRAIN_BRAIN_ID`, provider API keys and settings for output, time limits and sizes among them. An exported variable always wins, and is no longer dropped because the file names it too. The full list is in SECURITY.md.
- To load the `.env` of gbrain's own checkout in full while working on gbrain, run `bun --env-file=.env src/cli.ts`.

<!-- behavior-change: startup_settings_files -->
