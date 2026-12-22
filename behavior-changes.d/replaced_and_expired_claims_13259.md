---
kind: fix
---
Automatic extraction no longer saves a claim again that you corrected with remember and replaces when it reads the same note again, and a claim removed by the automatic 72-hour purge of deleted pages no longer blocks the other new facts about the same entity. Both are left out alone and listed in the result under skipped_claims with the reason (claim_replaced or purged_content), and they count in withdrawn_skipped. The old words added to the same note again without a later date stay out. gbrain doctor (facts_extraction_health) lists the corrected claims left out in the last 30 days with their note and the remember command that saves one after all. A claim you purged yourself still refuses the whole write, as before.
