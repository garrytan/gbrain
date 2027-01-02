---
important: data-loss
---
**A Slack channel source keeps its pages when the workspace deletes old messages by age.**

<!-- behavior-change: slack_aged_days_kept_15160 -->

### Fixed
- In a Slack workspace that deletes or hides its messages after some days, a `kind: slack` source deleted the day pages it had made once their messages aged out inside the lookback (7 days by default), and retired their facts. A day of which only a part aged out was replaced by what was left. Now the page is compared with what Slack shows before it is replaced or deleted, message by message. One that is missing counts as deleted by someone when it is less than a day old, or while the channel still shows an older one; otherwise it stays on the page, also with `--full`, next to what Slack still shows of that day. For this a page's header lists the Slack ids of its messages (`slack_ids`); pages from before get it when they are next written, and a page that changes only there keeps its facts, and one that an agent saved without its header keeps its messages. The rule and its limit are in `docs/guides/meeting-and-slack-sources.md`. Reported by @DaCal90.
