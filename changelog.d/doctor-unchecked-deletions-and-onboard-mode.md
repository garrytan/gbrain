**`gbrain doctor` no longer says "ok" while deleted pages are still unchecked, and `run_onboard` refuses a mode it doesn't know.**

### Fixed
- `gbrain doctor` checks up to 2,000 deleted pages per run for pages that a sync deleted although Git never held their file. When there were more, it said "ok" although one could be among the rest, and purging your deleted pages would then remove its only copy. It now warns, says how many it checked, and gives the exact preview command for the next part. Contributed by @Masashi-Ono0611
- The MCP tool `run_onboard` treated a mistyped mode as an automatic run: it asked for a spending limit and, once it had one, started the repairs. It now refuses and names `check`, `auto` and `auto-with-prompt`. Contributed by @Masashi-Ono0611

<!-- behavior-change: doctor_unchecked_deletions_11541 -->
<!-- behavior-change: run_onboard_unknown_mode_11540 -->
