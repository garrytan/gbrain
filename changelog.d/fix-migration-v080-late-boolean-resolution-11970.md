**Schema step 80 now converts takes that were resolved with only the legacy true/false after step 43.**

### Fixed
- Step 43 mapped `resolved_outcome` true/false to `resolved_quality` correct/incorrect once, then added the consistency CHECK. A take resolved later with the boolean alone passed that CHECK, because `NULL = 'correct'` is unknown and a CHECK accepts unknown, and kept a NULL quality: outside the quality index and the scorecard. Step 80, which re-creates the CHECK, now repeats the conversion first; unresolved takes keep a NULL quality, and partial and unresolvable verdicts are unchanged (#11970).
