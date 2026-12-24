---
important: data-loss
---
**When gbrain can't save the fact of a promise it found in your mail, the job now says so.**

### Fixed
- A promise found in mail is saved as an open loop and as a fact on the person's page. If that page refused the fact, for example because its `## Facts` table has a row gbrain can't read, the job still reported `extracted`. So `gbrain waiting` listed the promise, `gbrain recall` didn't know it, and nothing told you why. The job's result is now `facts_not_saved` and names the page and the row. Repair the row, then save the fact with `gbrain remember`. If the fact is still being saved when the job ends, the result gives the request to check instead. (#13337)
- Facts that were refused before this version aren't saved later by themselves. Their promises are still in `gbrain waiting`.

<!-- behavior-change: mail_fact_not_saved_13337 -->
