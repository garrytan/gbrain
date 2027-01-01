**The test that an accepted edit and a fact extraction survive `gbrain reindex --oversized` no longer fails now and then.**

### Fixed
- The test changed a waiting edit by hand and failed when the writer had just claimed it. It now waits until the writer lets the edit go. Nothing changes for users.
