**The stable channel notices an outdated promotion record, and one failed upgrade test no longer blocks an older release that is ready.**

### Changed
- When the newest release has passed its load test but its upgrade tests failed or are still running, the daily check now promotes the newest older release that passes every rule. Before this, stable stayed where it was until a maintainer stepped in or the tests finished.

### Fixed
- When `stable-record` and the stable tag name different promotions, the daily check stops and every forward promotion is refused. Restoring that branch from an outdated copy could otherwise let stable move twice in a day or forget a withdrawn release. A rollback still works.
- The message for a missing `stable-record` branch now says to take its last commit from the repository's Activity page, because a clone may be out of date.
