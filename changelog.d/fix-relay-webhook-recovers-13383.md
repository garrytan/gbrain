**A Relay webhook starts again by itself when its receiver is back, and no longer drops the events in between.**

### Fixed
- After ten failed attempts in a row, which a receiver that restarts for a few seconds can cause, a subscription paused for good: new events such as approval requests weren't recorded, waiting ones were given up, and only `gbrain relay webhook resume` or `replay` started it again. Events are now recorded during a pause, one of them is tried after a wait that grows to ten minutes, and the first success sends the rest. A subscription that is paused when you upgrade starts again with its next event.
- A subscription you turned off with `gbrain relay webhook pause` still records and sends nothing.
