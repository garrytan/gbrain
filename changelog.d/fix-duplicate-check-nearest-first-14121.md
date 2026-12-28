---
important: regression
---

**Saving a fact about a person or company with thousands of facts no longer takes many seconds or fails.**

### Fixed
- Before each save, GBrain looks for facts it already has about the same subject. It checked who may read every one of them and then kept the few nearest. It now starts with the nearest and stops once it has enough. On a made-up brain with 244,000 facts, that check took 16 seconds for a subject with 11,349 facts and now takes 0.1 seconds. Which facts it finds, and who may see them, stays the same. (#14121)
