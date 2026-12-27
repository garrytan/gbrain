---
important: regression
---
**A spending limit typed as `--max-cost-usd` is now obeyed by every paid command that takes `--max-usd`.**

<!-- behavior-change: max_cost_usd_obeyed -->

### Fixed
- `gbrain embed`, `reindex`, `book-mirror`, `jobs submit` and `doctor --remediate` accepted `--max-cost-usd 1` and ignored it, so with `--yes` the run had no limit. It now means the same as `--max-usd 1`, also for `features --auto-fix` and `decide enable`, which used to refuse it as an unknown flag. An amount GBrain can't read is refused before anything is sent.
- `gbrain skillopt --all --max-usd off` also lost the ceiling of the whole run (`--brain-wide-max-cost-usd`, $10 unless you set it) for the first skill. Each skill now gets at most what is left of it.

Reported by @DaCal90 (#13605).
