**Mention coverage no longer counts a page twice when the page was saved in the same millisecond as the last coverage count.**

### Fixed
- `gbrain` mention coverage (the pending-page count in entity reads and status) adds the pages saved since the last count to that saved count. The "since" time was cut to whole milliseconds, so a page saved less than a millisecond before the count was counted twice, and coverage showed one more pending page than there was. The time now keeps its microseconds on PGLite and on Postgres. A page saved at the count's exact microsecond still counts as pending.
- A known limit stays, and it is not new. A sweep counts pending pages and then saves the count time in a separate statement. A page saved between the two can be left out of coverage until the next sweep. A follow-up fixes it.
