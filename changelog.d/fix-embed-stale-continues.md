**`gbrain embed --stale` now goes on where the last run stopped, so failing pages at the front no longer keep the others waiting.**

### Fixed
- **Every waiting page gets its turn (#13443).** Each run started at the first waiting page. When pages at the front kept failing or were slow, they could use up the 30-minute limit every time, and the pages behind them were never embedded. A run now starts after the last page the stopped run tried, and comes back to the front afterwards. `--priority recent` still starts with the newest pages.
- **A run that did nothing no longer looks like a success.** When another embedding run is active, `gbrain embed --stale` says that it embedded nothing and exits with an error instead of 0. `gbrain features --auto-fix` reports it the same way.

<!-- behavior-change: embed_stale_busy_13443 -->

There is nothing to do after upgrading: the next scheduled run picks this up. If a scheduler treats every error as an alarm, let it run `gbrain embed --stale` less often or ignore exit 1 when `--json` says `lock_skipped`.
