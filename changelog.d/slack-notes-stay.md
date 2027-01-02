**Slack as yourself: what you write on a day's page stays when its messages are deleted, and what you take off it doesn't come back.**

### Fixed
- When every message of a day is deleted in Slack, its page goes only if nobody added anything to it. Otherwise it stays with the text, tags, takes and facts that were added. This holds for every collector that saves through the same store.
- What you take out of a page doesn't come back when the day is saved again from messages Slack no longer shows. A line you correct there moves under "Notes added to this page".
- `gbrain sync --full` also removes the page of a day whose messages were all deleted since the last sync.
- App messages and join notices that you skip later, and the answers below them, still follow edits and deletions in Slack.
- `--start` with a day begins at midnight in the source's time zone, also when the zone was given in an earlier command.
- The Slack bot: when a channel becomes private, pages that were saved without their header become private too.

Contributed by @DaCal90.
