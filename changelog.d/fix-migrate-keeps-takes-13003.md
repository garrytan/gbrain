---
important: data-loss
---
**`gbrain migrate --to pglite` no longer leaves your takes and grades behind.**

### Fixed

- Moving a brain to PGLite now copies takes with their grades, trust levels and vectors, along with the evidence, horizons, domains, drift decisions, proposals and nudges recorded against them. Before, none of it was copied. Takes written in a page came back later without their grades, and takes that existed only in the database were gone from the new brain. The same applies to `--to postgres` on Windows or with `migrate.graduation` turned off. (#13003)
- A take that a purge had hidden, or that only the owner may see, stays hidden on the new brain. If the move is interrupted, no take is left there without that protection.
- If the new database refuses a take, the move names it, copies no takes, and keeps you on the old brain.
- A target database that already holds facts, takes, proposals or open loops is refused unless you pass `--force`. If gbrain can't check the target, it stops instead of assuming it is empty.
- Takes on a deleted page stay behind with the page, and the summary says how many.
