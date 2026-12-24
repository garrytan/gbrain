**Your agent starts each session with your own preferences, even old ones.**

<!-- behavior-change: startup_list_keeps_own_preferences -->

### Changed
- The list of facts an agent gets at session start keeps two places for preferences you stated yourself, whatever their age, and fills any empty places with the rest. Until now a preference dropped off the list after a few newer facts. Each one shows the day it was saved, and the newest comes first. A preference counts when an agent saved it as your words or you confirmed it. Preferences saved with `remember` before December 26, 2026 count after those, because default setups didn't show agents that mark until then. Guesses, tool output and text worded like an order don't. Brains set up for other people too keep no places yet, because a saved preference doesn't say whose it is.
