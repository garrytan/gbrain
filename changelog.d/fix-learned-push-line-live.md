**The session-start "I learned N things" line now counts only what `gbrain learned` lists, says nothing at zero, and names the period it covers.**

### Fixed

- The line no longer counts a fact that was withdrawn, a promise whose loop is closed, or a page that was deleted after it was filled; it counts the live items `gbrain learned` would show.
- When nothing is waiting it prints no line.
- It says "since we last talked" instead of "last night".

<!-- behavior-change: learned_push_counts_live_14246 -->
