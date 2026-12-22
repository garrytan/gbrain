<!-- public-surface: no-behavior-change: removes the env.gbrain_direct_database_url field of engine status --json, which was never in a published version -->
**`GBRAIN_DIRECT_DATABASE_URL` works as in v0.60.881.0.**

### Changed
- `gbrain doctor`, `gbrain serve` and `gbrain engine status` treat `GBRAIN_DIRECT_DATABASE_URL` as they do in v0.60.881.0.

### Known issues
- **Known issue (#13130, as in v0.60.881.0):** If you move a Postgres brain to a new server, remove or update the old `GBRAIN_DIRECT_DATABASE_URL`; otherwise new saves wait in the queue while `gbrain doctor` reports the brain as healthy.
- **Known issue (#13148, as in v0.60.881.0):** Don't set up GBrain in a database where another application already has a table called `tasks`: setup can stop with an error, or change that table so the other application no longer sees its rows.
- **Known issue (#13131, since v0.60.817.0):** GBrain doesn't save facts from what you type after a Claude Code slash command, such as `/note Alice moved to Acme`. Until this is fixed, write the fact in a message without a slash command, or save it with `gbrain remember`.
