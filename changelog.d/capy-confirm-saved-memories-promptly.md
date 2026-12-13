---
important: regression
---
**A slow duplicate check no longer holds up confirmation for minutes after `remember` saves a fact on Postgres.**

### Fixed
- `remember` now limits the time Postgres spends checking for copies after a save. If the check times out, the saved fact stays committed and confirmed exact matches still appear. Some near matches may be missing from the notice.

Reported by @andreineacsu and @mmakunas in #11598. Contributed by @Masashi-Ono0611 in #11617.
