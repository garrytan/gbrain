**Your agent starts each session with your own preferences, even old ones.**

<!-- behavior-change: startup_list_keeps_own_preferences -->

### Changed
- The list of facts an agent gets at session start keeps two places for preferences you stated yourself, whatever their age, and fills any empty places with the rest. Until now a preference dropped off the list after a few newer facts. Preferences you confirmed come first, then those an agent saved as your words, each newest first and with the day it was saved. Preferences saved with `remember` before December 26, 2026 without that mark, which default setups didn't show agents until then, can take one of the two places when no other needs it; they read as an agent's note, not as your words. Guesses, tool output and text worded like an order get no place. Brains set up for other people too keep no places yet, because a saved preference doesn't say whose it is.
