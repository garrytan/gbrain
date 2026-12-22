<!-- public-surface: no-behavior-change: removes the env.gbrain_direct_database_url field of engine status --json, which was never in a published version -->
**The direct database address check, the check for another application's `tasks` table and the slash-command text fix (#13183) are taken out before they were released.**

### Changed
- `gbrain doctor`, `gbrain serve` and `gbrain engine status` treat `GBRAIN_DIRECT_DATABASE_URL` as they do in v0.60.881.0, so a healthy Postgres brain is no longer reported as unknown because of it (#13330).
