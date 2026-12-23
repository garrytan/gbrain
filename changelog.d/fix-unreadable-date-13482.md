---
bump: patch
---
**`gbrain chronicle-backfill` stops when it can't read the date you gave it, instead of queuing every page.**

### Fixed
- `gbrain chronicle-backfill --dated-since "last week" --yes` queued every meeting, conversation and calendar page for a paid extraction, because the date was quietly dropped. An impossible date such as `2026-13-45` did the same, and so did a blank `--dated-since` or `--since`, which is what a script passes when its variable isn't set. The command now stops before it queues anything, also in a dry run, and shows a date that works.

### Changed
- `--since` and `--dated-since` take a day (`2026-03-01`), a time (`2026-03-01T12:00:00Z`) or an age (`7d`). Other spellings that happened to work, such as `--dated-since "March 1, 2026"` or `--since yesterday`, are refused with an example.

### To take advantage
Nothing to do after upgrading. If a script passes another spelling, change it to `YYYY-MM-DD`. Pages that an earlier run queued by mistake and that haven't run yet are still waiting; `gbrain doctor` counts them under `auto_chronicle`.

<!-- behavior-change: chronicle_backfill_unreadable_date_13482 -->
