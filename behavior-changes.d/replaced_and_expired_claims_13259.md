---
kind: fix
---
Automatic extraction no longer saves a claim again that you corrected with remember and replaces when it reads the same note again, and a claim removed by the automatic 72-hour purge of deleted pages no longer blocks the other new facts about the same entity. Both are left out alone and listed in the result under skipped_claims with the reason (claim_replaced or purged_content), and they count in withdrawn_skipped. To go back to a claim you corrected, remember it. A claim you purged yourself still refuses the whole write, as before.
