---
important: regression
---

**A search that names someone with thousands of facts takes well under a second for their saved facts again, not many seconds.**

### Fixed
- When a search names a person or company, GBrain adds that person's or company's newest saved facts. It checked who may read every one of their facts and then kept the newest. It now starts with the newest and stops once it has enough. On a made-up brain with 244,000 facts, this read took 7 seconds for a person with 11,349 facts and now takes about 0.3 seconds. Which facts it finds, and who may see them, stays the same. (#13172)
