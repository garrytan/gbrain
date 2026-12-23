**A flag that limits a run is no longer accepted and then ignored: `--exclude`, a spending cap or `--check-only` now works or is refused before anything runs (#13431, #13605).**

### Fixed
- `gbrain import <dir> --exclude <glob>` imported the files it was told to leave out. It now leaves them out, matched like `gbrain sync --exclude` against the path below the folder (`--exclude 'drafts/**'`, repeatable). A pattern that matches no file is named, a missing pattern stops the import, and `--calls` refuses the flag. An import that left files out no longer marks the repository as fully synced, so the next `gbrain sync` still checks those files.
- `gbrain sync`, `gbrain autopilot`, `gbrain maintain` and other commands without a per-run cap accepted `--max-usd`, `--max-cost` or `--max-cost-usd` and spent without it. They now refuse the flag. So does `gbrain dream` for `--max-usd`, `--limit`, `--since` and `--threshold`, which only `gbrain dream retriage` reads.
- `gbrain embed --stale --yes --max-cost-usd 1` and `gbrain jobs submit <name> --max-cost-usd 1` ignored that spelling. They refuse it and take `--max-usd`.
- `gbrain features --auto-fix --max-usd <n>` compared the cap with the estimate only. The run now stops at the cap.
- A cap gbrain can't read stops the command before any paid call. `--max-usd 1,50`, `--max-usd '$1'`, `--max-usd 0` or a missing amount counted as no cap, so `gbrain embed`, `reindex`, `book-mirror`, `features --auto-fix` and `jobs submit` with `--yes` ran under 1.5 times the estimate. Two caps that disagree are refused as well. `gbrain doctor --remediate --max-usd 0` still runs only the free steps, and `gbrain eval suspected-contradictions` refuses a malformed `--budget-usd` or `--limit`.
- `gbrain skillopt --all --max-usd off` also lost the ceiling of the whole run, so the first skill had no cap at all. Each skill now gets at most what is left of `--brain-wide-max-cost-usd` ($10 unless you set it).
- `gbrain upgrade --check-only` and `gbrain post-upgrade --check-only` really upgraded. They refuse the flag, and `gbrain self-upgrade --check-only` is the one that only checks. `--cost-estimate` on `upgrade` and `--max-runtime` on `embed`, `enrich` and `reindex` are refused too, because nothing read them.
- `gbrain eval prune --older-than 30d --dry-run` works as its help says. It was refused.

### What to do
- **If you used `gbrain import --exclude`,** look for the pages you meant to leave out with `gbrain find '<folder>/*'` and remove each with `gbrain delete <slug>`.
- **If a script stops with an unknown flag,** remove the flag, because it never had an effect. To limit what background work spends, use the settings in `docs/operations/spend-controls.md`.

<!-- behavior-change: limit_flags_refused_when_unread_13431 -->

Contributed by @DaCal90.
