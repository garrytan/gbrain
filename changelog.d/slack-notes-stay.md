**Slack as yourself: what you write on a day's page stays when its messages are deleted, and what you take off it doesn't come back.**

### Fixed
- When every message of a day is deleted in Slack, its page goes only if nobody wrote on it. Otherwise it stays with what was written there. This holds for every collector that saves through the same store.
- A message that Slack no longer shows and that you take out of a page, or correct there, stays as you left it when the day is saved again.
- `gbrain sync --full` also removes the page of a day whose messages were all deleted since the last sync.
- App messages and join notices that you skip later, and the answers below them, still follow edits and deletions in Slack.
- `--start` with a day begins at midnight in the source's time zone, also when the zone was given in an earlier command.
- The Slack bot: when a channel becomes private, pages that were saved without their header become private too.

Contributed by @DaCal90.
