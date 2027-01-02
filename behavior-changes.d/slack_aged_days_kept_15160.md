---
kind: fix
---
A Slack channel source now keeps its day pages when Slack drops the messages by age. Until now, in a workspace that deletes or hides its messages after some days, a day that aged out inside the lookback (7 days by default) was deleted from the brain and its facts were retired. A missing message now counts as deleted by someone only when it is less than a day old, or while the channel still shows an older one; otherwise the day's page keeps what it has and only takes what is new or corrected. Pages that were already hidden this way can be restored for 72 hours after they were hidden.
