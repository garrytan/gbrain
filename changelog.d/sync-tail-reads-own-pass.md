---
bump: patch
---

**On Postgres, the last step of a sync no longer reads every page the source ever imported.**

### Fixed
- After a sync, GBrain looks up which pages that run imported, so it can connect their links first. On a source with one large first import, Postgres could answer that by reading every import of the source, each with its full text. It now reads only the imports of the runs in question: 35 blocks instead of 31,140 for a sync of one page, on a made-up source with 4,000 pages. The pages it finds are the same.

### To take advantage
- Nothing to do after upgrading, except restarting `gbrain serve` if it runs all the time.
