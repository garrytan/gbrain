---
kind: fix
---
Background jobs now do what they were asked. `gbrain extract-conversation-facts --background` without `--source-id` goes through every source, and `--max-cost-usd` covers all of them together (such a job used to fail). `gbrain connectors sync <provider> --background` keeps `--embed` and `--window-days`, and a new sync no longer gets the number of a finished one. An `embed` job for named pages fails when a page was not embedded (it used to report completed). `gbrain skillopt <skill> --background` is accepted.
