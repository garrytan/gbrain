**The stable channel now moves forward at most once a day.**

### Changed
- A stable promotion is refused until 23 hours after the last one and never lands on the same UTC day as it, whether the scheduled check or a maintainer starts it. No fix is exempt. Before this, the 05:17 and 13:17 UTC checks could both move stable on the same day.
- A release that qualifies too soon is held, and the first check after the limit chooses again from the releases that qualify by then. The check names the held release and the time the limit opens, and it still starts a missing soak on the newest release.
- Two promotions that start together cannot both move stable. Each one re-reads the promotion records just before it moves the tag, and its push is refused when stable changed since it started.
- A forward promotion is refused when the `stable-record` branch that holds the promotion history is missing or cannot be fetched. The message says how to restore it.
- A rollback to an older release, or back to one that was stable before, still works at any time.
