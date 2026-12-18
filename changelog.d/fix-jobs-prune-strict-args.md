**`gbrain jobs prune` no longer deletes more than it was asked to when its age or a filter is not one it reads.**

<!-- behavior-change: jobs_prune_strict_arguments -->

### Fixed
- `gbrain jobs prune --older-than` read its value with `parseInt`, so `1y` pruned every finished job older than one day, `6m` older than six days and `2w` older than two. Only whole days (`30` or `30d`) are accepted now; anything else is refused before any row is deleted.
- `gbrain jobs prune --status failed`, `--queue nightly`, `--name sync` and a positional such as `400d` were ignored and the default prune ran. They are refused now, as are `--older-than` without a value and a repeated `--older-than`.
- `gbrain jobs prune --help` said failed jobs are deleted; they are kept.
