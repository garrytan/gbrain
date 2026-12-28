---
---
**`gbrain propose` no longer reads the links of every page for each recurring meeting (#12339).**

### Fixed
- The check for a page that prepares a meeting, the examples and the progress of an accepted job now find their pages through an index. On a large brain with many links, the check took seconds for each recurring meeting.
- A page that links to a meeting counts as its preparation also when the meeting's slug has a comma.

Contributed by @DaCal90.
