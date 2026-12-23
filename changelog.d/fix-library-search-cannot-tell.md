---
bump: patch
---

**A reference library no longer says "verified, zero matches" when its search can't tell.**

### Fixed

- A search with no result now says it can't tell in three cases: the question or the library is in Chinese, Japanese, Korean, Thai or a similar script, the question has no word the index can look up, or the index found pages and the relevance check left them all out, as with `prefecture` for `préfecture`. Before, the answer was "Verified complete coverage … zero matching passages", also for words that are on the library's pages. Archives that are already indexed need no rebuild.

Finding words inside Chinese, Japanese, Korean and Thai text, and pages whose accents the question leaves out, doesn't work yet.
