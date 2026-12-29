**A flag that asks gbrain to do less is no longer accepted and then ignored: `--exclude`, `--check-only` and `--cost-estimate` work or are refused before anything runs.**

### Fixed
- `gbrain import <dir> --exclude <glob>` imported the files it was told to leave out. It now leaves them out, matched like `gbrain sync --exclude` against the path below the folder (`--exclude 'drafts/**'`, repeatable). A pattern that matches no file is named, a missing pattern stops the import, and `--calls` refuses the flag. An import that left files out no longer marks the repository as fully synced, so the next `gbrain sync` still checks those files (#13431).
- `gbrain upgrade --check-only` and `gbrain post-upgrade --check-only` really upgraded. They refuse the flag; `gbrain self-upgrade --check-only` is the one that only checks. `sync` and `maintain` refuse it too, and `upgrade` refuses `--cost-estimate`.
- `gbrain eval prune --older-than 30d --dry-run` works as its help says. It was refused.
- When the database can't answer whether `cycle.lint_fix` is off, the nightly lint step only reports, and no longer changes your files.

### What to do
- **If you used `gbrain import --exclude`,** look for the pages you meant to leave out with `gbrain find '<folder>/*'` and remove each with `gbrain delete <slug>`.
- **If a script stops with an unknown flag,** remove the flag: it never had an effect.

<!-- behavior-change: limit_flags_refused_when_unread_13431 -->

Contributed by @DaCal90
