**Facts stay correct when conversation extraction and fact supersession race with other writers.**

### Fixed
- A conversation claim that a later extraction marked private can no longer be made public again by an older extraction that finishes after it. A run that only narrowed a claim, without adding rows, used to leave the page looking unchanged to that older run.
- A stale conversation extraction whose stored settings are malformed is now skipped like any other stale extraction. It no longer records a "not extractable" outcome over the page's newer facts.
- A superseded or retired fact stays expired when a fence reconcile runs between its expiry and the strike of its row in the page's facts table. The reconcile used to read the row as still active and reactivate it.
- When a database-only supersession or retirement cannot take the page lock, the result now carries a warning that the page's stored body was not struck. It used to report a clean run.

<!-- behavior-change: facts_race_fixes_11568 -->
