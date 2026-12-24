**On Windows too, gbrain now starts the same way in every folder.**

### Fixed
- The `gbrain` command, its hooks, services and launchers no longer load the `bunfig.toml`, `tsconfig.json` or `jsconfig.json` of the folder they are started in. Linux and macOS got this in the last release. The next `gbrain upgrade` or `bun install -g` puts it in place; you have nothing to set. An upgrade of a clone that you linked with `bun link` renews its launcher too.
- A plain `bun src/cli.ts` in a folder whose `.env` names one of gbrain's internal start variables now runs the command you typed.
