**`gbrain doctor` no longer says "ok" while deleted pages are still unchecked, and `run_onboard` refuses a mode it doesn't know.**

### Fixed
- `gbrain doctor` looks at 2,000 deleted pages at a time for files that Git never held. When there were more, it said "ok" although a page that is about to be purged for good could be among the rest. It now warns, says how many it checked, and gives the exact preview command for the next part. Contributed by @Masashi-Ono0611
- The MCP tool `run_onboard` treated a mistyped mode like `automatic` as a real run: it asked for a spending limit and, once it had one, started the repairs. It now refuses and names `check`, `auto` and `auto-with-prompt`. Contributed by @Masashi-Ono0611

<!-- behavior-change: doctor_unchecked_deletions_11541 -->
<!-- behavior-change: run_onboard_unknown_mode_11540 -->
