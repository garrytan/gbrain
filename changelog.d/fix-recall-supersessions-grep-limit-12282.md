**`recall --supersessions --grep` now filters before the limit, so a newer non-matching supersession no longer hides an older match.**

### Fixed
- `gbrain recall --supersessions --grep <text> --limit N` and the `recall` tool with `supersessions` and `grep` fetched the newest N supersessions and only then filtered them by text, so with two superseded facts, an older one matching and a newer one not, `--limit 1` returned no fact and a total of 0. `listSupersessions` takes `grep` and applies it in SQL with the same escaped, case-insensitive substring match as the other fact lists, before ordering and the limit, on PGLite and Postgres; both recall paths pass it (#12282).

<!-- public-surface: no-behavior-change: additive optional grep on BrainEngine.listSupersessions (exported types golden); a call without it returns the same rows -->
