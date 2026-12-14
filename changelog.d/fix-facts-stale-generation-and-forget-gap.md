**Facts stay correct when conversation extraction and fact supersession race with other writers.**

### Fixed
- A conversation claim that a later extraction marked private can no longer be made public again by an older extraction that finishes after it. A run that only narrowed a claim, without adding rows, used to leave the page looking unchanged to that older run.
- A stale conversation extraction whose stored settings are malformed is now skipped like any other stale extraction. It no longer records a "not extractable" outcome over the page's newer facts.
- A superseded or retired fact stays expired when a fence reconcile runs between its expiry and the strike of its row in the page's facts table. The reconcile used to read the row as still active and reactivate it.
- A supersession or retirement that loses to another forget of the same fact while a reconcile runs now returns `already_expired` and leaves the winner's strike alone. Both calls used to report success, and the page's facts table showed the row struck twice with two different markers.
- When a database-only supersession or retirement cannot take the page lock to confirm its expiry, it now fails with the lock error instead of reporting success. A reconcile in that window could have reactivated the fact. A database-only withdrawal still succeeds, because the withdrawal record keeps the fact expired, and its result now warns that the page's stored body was not struck.
- A superseded fact whose replacement link a reconcile cleared while the forget was still writing the page is linked to its replacement again.
- A fact superseded by a fact on another page keeps its link to the replacement when the page's facts are reconciled again. The reconcile used to read forget's bare `superseded` marker as no link and clear it. Removing the marker or the strike still clears the link.
- A conversation claim that a partial extraction marked private, on a page where no copy of the claim was stored yet, can no longer be published as public by an older extraction that finishes after it. The partial run now keeps an expired private history row for the claim.

<!-- behavior-change: facts_race_fixes_11568 -->
