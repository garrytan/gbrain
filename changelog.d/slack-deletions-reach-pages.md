**Slack pages follow deletions and edits after a stopped sync, during a sync, and on pages an agent saved.**

### Fixed
- Slack as yourself: the next sync also checks the days whose pages were saved by a sync that was stopped hard. What you wrote on such a page stays.
- A Slack channel source reads a page again after Slack has answered, so what somebody takes off or corrects during a sync stays that way. A note, an empty line or other line ends that somebody put into a message take none of its lines off the page when Slack drops old messages.
- A Slack channel source knows its messages also on a page that an agent saved without its header, and follows edits, deletions and new names there, for replies that were also sent to the channel too. Pages from an earlier version follow edits and new names as well.
- `gbrain sources status` shows the counts of a collector's last run also on a brain with the write journal.

Contributed by @DaCal90.
