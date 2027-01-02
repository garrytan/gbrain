---
kind: fix
---
A Slack channel source now keeps its day pages when Slack drops the messages by age. Until now, in a workspace that deletes or hides its messages after some days, a day that aged out inside the lookback (7 days by default) was deleted from the brain and its facts were retired. A missing message now counts as deleted by someone only when it is less than a day old, or while the channel still shows an older one; otherwise it stays on the day's page, which takes what is new or corrected. The page's header lists the Slack ids of its messages (`slack_ids`). Pages that were already hidden this way can be restored for 72 hours after they were hidden; the facts read from them don't come back with them.
